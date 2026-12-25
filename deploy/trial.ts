/**
 * Plays the real Ichor engine through whole quests on this machine, without any model or real T3 Code.
 * Everything lives inside one temporary folder that is removed at the end, also after an error.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Kept } from "../src/quests.ts"
import type { Project, Quest, Task } from "../src/types.ts"
import { limit, pool, spawnGroup, tracker } from "./side.ts"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }

const root = process.env.ICHOR_TRIAL_ROOT
if (!root) {
  // Bun.spawn without `env` inherits the startup OS environ, not later mutations to process.env.
  // Run each scenario in its own clean, isolated environment and remove every temporary folder on exit.
  const src = readFileSync(import.meta.path, "utf8")
  const allNames = [...src.matchAll(/^\s*await scenario\("([^"]+)"/gm)].map(m => m[1]!)
  need(allNames.length > 0, "No scenarios found in deploy/trial.ts.")
  need(new Set(allNames).size === allNames.length, "Duplicate scenario name in deploy/trial.ts.")

  const filter = process.argv.slice(2).join(" ")
  const matched = filter ? allNames.filter(n => n.includes(filter)) : allNames
  if (!matched.length) {
    console.error(`No scenario matched "${filter}".`)
    process.exit(1)
  }

  const childEnv = (tmp: string, exact: string) => {
    const binDir = `${tmp}/bin`
    mkdirSync(binDir, { recursive: true })
    writeFileSync(`${binDir}/ssh`, `#!/usr/bin/env bash
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
host="$1"
shift
cmd="$1"
export ICHOR_TRIAL_SERVER="$host"
exec bash -c "$cmd"
`)
    chmodSync(`${binDir}/ssh`, 0o755)
    return {
      PATH: `${binDir}:${process.env.PATH!}`,
      HOME: tmp,
      ICHOR_HOME: `${tmp}/ichor`,
      T3CODE_HOME: `${tmp}/t3`,
      ICHOR_TEST: "1",
      ICHOR_TRIAL_ROOT: tmp,
      ICHOR_TRIAL_EXACT: exact,
      ICHOR_TRIAL_REAL_HOME: process.env.HOME ?? "",
      ICHOR_TRIAL_REAL_T3: process.env.T3CODE_HOME ?? "",
    }
  }

  const track = tracker()
  if (matched.length === 1) {
    const tmp = mkdtempSync("/tmp/ichor-trial-")
    track.addDir(tmp)
    const child = spawnGroup([process.execPath, import.meta.path], { inherit: true, env: childEnv(tmp, matched[0]!) })
    track.addChild(child)
    let code = 1
    try { code = await child.exited } finally {
      track.dropChild(child)
      if (!track.cleanDir(tmp)) { console.error("Temporary folder was left behind:", tmp); code = 1 }
    }
    process.exit(code)
  }

  const reqJobs = Number(process.env.ICHOR_TRIAL_JOBS)
  const jobs = Number.isInteger(reqJobs) && reqJobs >= 1 ? reqJobs : limit()
  const startedAll = Date.now()
  type Result = { name: string; ok: boolean; ms: number }
  const results = await pool(matched, jobs, async (name): Promise<Result> => {
    if (track.stopping) return { name, ok: false, ms: 0 }
    const tmp = mkdtempSync("/tmp/ichor-trial-")
    track.addDir(tmp)
    const started = Date.now()
    let stdout = "", stderr = "", code = 1, leftBehind = false
    const child = spawnGroup([process.execPath, import.meta.path], { env: childEnv(tmp, name) })
    track.addChild(child)
    try {
      ;[stdout, stderr, code] = await Promise.all([child.stdout, child.stderr, child.exited])
    } finally {
      track.dropChild(child)
      leftBehind = !track.cleanDir(tmp)
    }
    const ms = Date.now() - started
    const passLines = stdout.split(/\r?\n/).filter(l => l.startsWith("PASS "))
    const failLines = stderr.split(/\r?\n/).filter(l => l.startsWith("FAIL "))
    const ok = !leftBehind && code === 0 && passLines.length === 1 && passLines[0]!.startsWith(`PASS ${name} (`) && failLines.length === 0
    if (stdout) process.stdout.write(stdout.endsWith("\n") ? stdout : `${stdout}\n`)
    if (stderr) process.stderr.write(stderr.endsWith("\n") ? stderr : `${stderr}\n`)
    if (leftBehind) process.stderr.write(`FAIL ${name}: temporary folder left behind: ${tmp}\n`)
    else if (!ok && failLines.length === 0) process.stderr.write(`FAIL ${name}: exited ${code} (pass=${passLines.length}, fail=${failLines.length})\n`)
    return { name, ok, ms }
  })

  const totalMs = Date.now() - startedAll
  const passed = results.filter(r => r.ok).length
  const failedNames = results.filter(r => !r.ok).map(r => r.name)
  console.log(`\n${passed}/${results.length} passed in ${(totalMs / 1000).toFixed(1)}s (${jobs} parallel)`)
  if (failedNames.length) {
    console.error("Failed:")
    for (const n of failedNames) console.error(`  - ${n}`)
  }
  console.log("Slowest:")
  for (const r of [...results].sort((a, b) => b.ms - a.ms).slice(0, 5)) {
    console.log(`  ${(r.ms / 1000).toFixed(1).padStart(5)}s  ${r.name}`)
  }
  process.exit(failedNames.length ? 1 : 0)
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

type RoleMap = Partial<Record<"god" | "leader" | "builder" | "tester" | "scout" | "repair" | "judge" | "check" | "care" | "any", Step | Step[]>>

/** Routes each turn by the tag in its thread title. A list of steps is played in order. */
export function byRole(map: RoleMap): Agent {
  const handlers: Record<string, Agent> = {}
  for (const [k, v] of Object.entries(map)) {
    if (v === undefined) continue
    handlers[k] = Array.isArray(v) ? seq(...v) : typeof v === "function" ? v : () => v
  }
  const roleOf = (title: string) => {
    if (title.startsWith("[GOD]")) return "god"
    if (title.startsWith("[CARE]")) return "care"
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
const threadsDir = \`\${home}/threads\`, worktreesDir = \`\${home}/worktrees\`, sessionsDir = \`\${home}/sessions\`
const projectsFile = \`\${home}/projects.json\`, urlFile = \`\${home}/agent.url\`, refuseFile = \`\${home}/refuse-settle.json\`, refuseCfgFile = \`\${home}/refuse-configure.json\`, limitsFile = \`\${home}/limits.json\`
mkdirSync(threadsDir, { recursive: true })
mkdirSync(worktreesDir, { recursive: true })
mkdirSync(sessionsDir, { recursive: true })

const args = process.argv.slice(2)
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const flags = (name: string) => { const out: string[] = []; for (let i = 0; i < args.length; i++) if (args[i] === name && args[i + 1] !== undefined) out.push(args[i + 1]!); return out }
const providerOpt: Record<string, string> = { claudeAgent: "effort", antigravity: "thought_level", opencode: "variant", codex: "reasoningEffort" }
const optionsOf = (provider: string) => {
  const want = providerOpt[provider] ?? "effort"
  const kept: { id: string; value: string }[] = []
  for (const raw of flags("--option")) {
    const eq = raw.indexOf("=")
    if (eq <= 0) continue
    const id = raw.slice(0, eq), value = raw.slice(eq + 1)
    if (id === want && value) kept.push({ id, value })
  }
  return kept.slice(-1)
}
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
    if (project && d.projectDir !== project) continue
    out.push({ threadId: d.threadId, title: d.title, status: d.status, link: d.link, updatedAt: d.updatedAt, settled: !!d.settled, pendingBackgroundTasks: d.pendingBackgroundTasks ?? 0 })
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

if (cmd === "auth" && sub === "session" && args[2] === "issue") {
  const sessionId = \`ses-\${crypto.randomUUID().slice(0, 12)}\`, token = \`tok-\${crypto.randomUUID()}\`, subject = flag("--subject") ?? ""
  atomicWrite(\`\${sessionsDir}/\${sessionId}.json\`, { sessionId, token, subject })
  console.log(JSON.stringify({ sessionId, token, subject, scopes: flags("--scope") }))
  process.exit(0)
}

if (cmd === "auth" && sub === "session" && args[2] === "revoke") {
  const sid = args[3]
  const p = \`\${sessionsDir}/\${sid}.json\`
  if (sid && existsSync(p)) {
    const { rmSync } = await import("node:fs")
    rmSync(p, { force: true })
  }
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}

if (cmd === "mcp" && sub === "url") {
  const srv = process.env.ICHOR_TRIAL_SERVER ? \`?server=\${encodeURIComponent(process.env.ICHOR_TRIAL_SERVER)}\` : ""
  const mcpUrl = readFileSync(urlFile, "utf8").trim().replace(/\\/turn$/, \`/mcp\${srv}\`)
  console.error("Hint: authenticate with a scoped mcp-client bearer token.")
  console.log(JSON.stringify({ url: mcpUrl }))
  process.exit(0)
}

if (cmd === "usage" && sub === "limits") {
  console.log(existsSync(limitsFile) ? readFileSync(limitsFile, "utf8") : JSON.stringify({ readAt: new Date().toISOString(), cached: true, accounts: [] }))
  process.exit(0)
}

if (cmd === "thread" && sub === "configure") {
  const id = args[2]!, d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  const nextProvider = flag("--provider"), nextModel = flag("--model")
  if (!nextProvider && !nextModel) {
    console.log(JSON.stringify({ instanceId: d.provider, model: d.model, ...(d.options?.length ? { options: d.options } : {}) }))
    process.exit(0)
  }
  const refCfg: string[] = existsSync(refuseCfgFile) ? JSON.parse(readFileSync(refuseCfgFile, "utf8")) : []
  if (refCfg.includes(id) || refCfg.includes("*")) {
    console.error("Cannot reconfigure thread with another provider")
    process.exit(1)
  }
  const provider = nextProvider ?? d.provider, model = nextModel ?? d.model, opts = optionsOf(provider), effort = opts[0]?.value ?? ""
  d.provider = provider; d.model = model; d.options = opts; d.effort = effort
  d.fullModel = \`\${provider}/\${model}\${effort ? \`:\${effort}\` : ""}\`
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  console.log(JSON.stringify({ instanceId: d.provider, model: d.model, ...(d.options?.length ? { options: d.options } : {}) }))
  process.exit(0)
}

if (cmd === "thread" && sub === "settle") {
  const id = args[2]!, d = readThread(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  const rules: Record<string, { left: number; why?: string }> = existsSync(refuseFile) ? JSON.parse(readFileSync(refuseFile, "utf8")) : {}
  const rule = rules[id]
  if (rule && (rule.left < 0 || rule.left > 0)) {
    if (rule.left > 0) {
      rule.left--
      if (rule.left === 0) delete rules[id]
      atomicWrite(refuseFile, rules)
    }
    d.pendingBackgroundTasks = 1
    atomicWrite(threadPath(id), d)
    console.error(rule.why ?? "Cannot settle thread: still running background agents or commands")
    process.exit(1)
  }
  d.settled = true
  d.pendingBackgroundTasks = 0
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}

if (cmd === "thread" && sub === "start") {
  const projectDir = args[2]!, message = await readInput(args[3])
  const title = flag("--title") ?? "", provider = flag("--provider") ?? "", model = flag("--model") ?? "", opts = optionsOf(provider), effort = opts[0]?.value ?? ""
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
    threadId, projectDir, title, provider, model, options: opts, effort, fullModel, branch, worktree,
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
const catalogMod = await import("../src/catalog.ts")
const cleanupMod = await import("../src/cleanup.ts")
const god = await import("../src/god.ts")
const prompts = await import("../src/prompts.ts")
const quests = await import("../src/quests.ts")
const going = await import("../src/going.ts")
const leaders = await import("../src/leaders.ts")
const models = await import("../src/models.ts")
const serversMod = await import("../src/servers.ts")
const t3 = await import("../src/t3.ts")
const historyMod = await import("../src/history.ts")
const statusMod = await import("../src/status.ts")
const careMod = await import("../src/care.ts")
const suggestMod = await import("../src/suggest.ts")

function assertPartsAddUp(q: Quest, tasks: Task[]) {
  const p = historyMod.past(q, tasks)
  const sum = historyMod.PARTS.reduce((acc, k) => acc + p.parts[k], 0)
  need(Math.abs(sum - p.minutes) < 1e-6, `Parts must add up to quest minutes: sum=${sum} minutes=${p.minutes} parts=${JSON.stringify(p.parts)}`)
  return p
}

need(store.home.startsWith(root), `Store home escaped the temporary folder: ${store.home}`)
need(store.state.kind === "file", `Expected local file store, got ${store.state.kind}`)

// Two local servers with ssh null and fresh load renewed every few seconds.
const SERVERS = ["alpha", "beta"] as const
let fullServers = false
let offlineServers = false
const freshLoad = () => offlineServers
  ? { at: Date.now(), online: false, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100, error: "server does not answer" }
  : fullServers
    ? { at: Date.now(), online: true, cores: 8, load1: 99, freeGb: 1, totalGb: 32, diskGb: 100 }
    : { at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 }
const syncServerLoads = () => {
  for (const id of SERVERS) {
    const s = store.get("server", id)
    if (s) store.show("server", { ...s, load: freshLoad() })
  }
}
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

const TRIAL_CAPABILITIES = {
  providers: [
    { providerInstanceId: "claudeAgent", driverKind: "claudeAgent", canRunChildTask: true, constraints: [], models: [
      { id: "claude-opus-5-6", label: "Claude Opus 5.6", favorite: true, options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }] },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "high" }] },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }] },
    ] },
    { providerInstanceId: "antigravity", driverKind: "antigravity", canRunChildTask: true, constraints: [], models: [
      { id: "gemini-4-neon", label: "Gemini Neon", favorite: true, options: [{ id: "thought_level", values: ["low", "medium", "high", "xhigh"], default: "high" }] },
    ] },
    { providerInstanceId: "opencode", driverKind: "opencode", canRunChildTask: true, constraints: [], models: [
      { id: "zai-coding-plan/glm-5.4", label: "glm-5.4", options: [{ id: "variant", values: ["t3:default", "low", "high", "max"], default: "t3:default" }] },
    ] },
    { providerInstanceId: "codex", driverKind: "codex", canRunChildTask: true, constraints: [], models: [
      { id: "gpt-6.3-astra", options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }] },
    ] },
  ],
}

let serverCapabilities: Record<string, { providers: unknown[] }> = {}
const agentServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(r) {
    try {
      const reqUrl = new URL(r.url)
      if (reqUrl.pathname === "/mcp") {
        const auth = r.headers.get("authorization") ?? ""
        const tok = auth.startsWith("Bearer ") ? auth.slice(7) : ""
        const sd = `${t3Home}/sessions`
        const sessions: { sessionId: string; token: string; subject: string }[] = existsSync(sd)
          ? readdirSync(sd).filter(f => f.endsWith(".json")).flatMap(f => { try { return [JSON.parse(readFileSync(`${sd}/${f}`, "utf8"))] } catch { return [] } })
          : []
        if (!sessions.some(s => s.token === tok && s.subject === "mcp-client")) return new Response("Unauthorized", { status: 401 })
        const rpc = await r.json() as { id?: unknown; method?: string; params?: { name?: string } }
        if (rpc.method === "initialize") return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }, { headers: { "mcp-session-id": "trial-mcp-1" } })
        if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 })
        if (rpc.method === "tools/call" && rpc.params?.name === "orchestrator_capabilities") {
          const srv = reqUrl.searchParams.get("server") ?? ""
          const caps = (srv && serverCapabilities[srv]) || TRIAL_CAPABILITIES
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(caps) }] } })
        }
        return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Unknown method" } })
      }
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
const origLiveTiming = { ...quests.liveTiming }
const origCleanupWaits = [...cleanupMod.cleanupTiming.waits]
const refuseSettleFile = `${t3Home}/refuse-settle.json`
const refuseConfigureFile = `${t3Home}/refuse-configure.json`
const limitsDataFile = `${t3Home}/limits.json`
function refuseSettle(threadId: string, times: number, why?: string) {
  const cur: Record<string, { left: number; why?: string }> = existsSync(refuseSettleFile) ? JSON.parse(readFileSync(refuseSettleFile, "utf8")) : {}
  cur[threadId] = { left: times, ...(why ? { why } : {}) }
  writeFileSync(refuseSettleFile, JSON.stringify(cur))
}
function clearRefuseSettle() {
  if (existsSync(refuseSettleFile)) rmSync(refuseSettleFile, { force: true })
}
function refuseConfigure(threadId: string) {
  const cur: string[] = existsSync(refuseConfigureFile) ? JSON.parse(readFileSync(refuseConfigureFile, "utf8")) : []
  if (!cur.includes(threadId)) cur.push(threadId)
  writeFileSync(refuseConfigureFile, JSON.stringify(cur))
}
function clearRefuseConfigure() {
  if (existsSync(refuseConfigureFile)) rmSync(refuseConfigureFile, { force: true })
}
function readFakeThread(threadId: string): { settled?: boolean; pendingBackgroundTasks?: number } | undefined {
  const p = `${t3Home}/threads/${threadId}.json`
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : undefined
}
function finishFakeThread(threadId: string, text: string) {
  const p = `${t3Home}/threads/${threadId}.json`
  const d = JSON.parse(readFileSync(p, "utf8"))
  d.status = "completed"
  d.messages = [...(d.messages ?? []), { role: "assistant", text }]
  d.updatedAt = new Date().toISOString()
  const tmp = `${p}.done.${Math.random().toString(36).slice(2)}`
  writeFileSync(tmp, JSON.stringify(d))
  renameSync(tmp, p)
}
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
  const exact = process.env.ICHOR_TRIAL_EXACT
  if (exact !== undefined ? name !== exact : !name.includes(process.env.ICHOR_TRIAL_ONLY ?? "")) return
  const started = Date.now()
  currentTurns = []
  currentAgent = () => { throw new Error(`Scenario "${name}" set no agent.`) }
  going.probe.running = origRunning
  Object.assign(quests.liveTiming, origLiveTiming)
  cleanupMod.cleanupTiming.waits = [...origCleanupWaits]
  clearRefuseSettle()
  clearRefuseConfigure()
  serverCapabilities = {}
  if (existsSync(limitsDataFile)) rmSync(limitsDataFile, { force: true })
  fullServers = false
  offlineServers = false
  for (const id of SERVERS) {
    const s = store.get("server", id)
    if (s && s.ssh !== null) store.save("server", { ...s, ssh: null })
  }
  syncServerLoads()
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
    fullServers = false
    serverCapabilities = {}
    if (existsSync(limitsDataFile)) rmSync(limitsDataFile, { force: true })
    for (const id of SERVERS) {
      const s = store.get("server", id)
      if (s) {
        if (s.ssh !== null) store.save("server", { ...s, ssh: null })
        store.show("server", { ...s, ssh: null, load: freshLoad() })
      }
    }
    going.probe.running = origRunning
    Object.assign(quests.liveTiming, origLiveTiming)
    cleanupMod.cleanupTiming.waits = [...origCleanupWaits]
    clearRefuseSettle()
    clearRefuseConfigure()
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

  await scenario("leaders name their field and remember once", async c => {
    const p1a = "With a changed HOME the mise shim of bun fails; start Ichor with the real binary from process.execPath."
    const p1b = "On this machine `bun` is a mise shim that fails when HOME is changed. For an isolated start, call the real binary that process.execPath names."
    const p2a = "To look at the Ichor page with made-up data, write rows into the docs table (kind, id, json) of $ICHOR_HOME/ichor.db before the start, run src/main.ts with ICHOR_EMPTY=1 and no TS_KEY, and sign in at /open/<contents of $ICHOR_HOME/key>."
    const p2b = "Test the CLI without touching anything real: put documents into $ICHOR_HOME/ichor.db (table docs: kind, id, json), then start src/main.ts with ICHOR_EMPTY=1, which leaves the engine and measuring loops off. The key is in $ICHOR_HOME/key."

    // Direct checks on alike(): pairs match, cross-pairs / differing numbers / differing 'not' do not.
    need(leaders.alike(p1a, p1b), "Pair one must be alike.")
    need(leaders.alike(p2a, p2b), "Pair two must be alike.")
    need(!leaders.alike(p1a, p2a) && !leaders.alike(p1a, p2b) && !leaders.alike(p1b, p2a) && !leaders.alike(p1b, p2b), "Cross-pairs must not be alike.")
    need(!leaders.alike("Wait 5 minutes before retrying the server.", "Wait 10 minutes before retrying the server."), "Notes differing in a number must never be alike.")
    need(!leaders.alike("Use the mise bun shim when HOME is changed.", "Do not use the mise bun shim when HOME is changed."), "Notes differing in 'not' must never be alike.")
    need(!leaders.alike("Keep error messages short.", "Keep error messages detailed."), "Short notes with different words must not be alike.")
    need(leaders.alike("Always run bun run check", "Run bun run check"), "Nearly equal short notes must be alike.")
    // Long notes about different subjects (e.g. quest page vs history page) must NOT join, even with >= 8 shared stems.
    need(!leaders.alike(
      "On the quest page, keep the header, status band, and task list visible on desktop and phone screens in light and dark mode.",
      "On the history page, keep the header, summary cards, and retry breakdown visible on desktop and phone screens in light and dark mode.",
    ), "Long notes sharing 8+ stems about quest page vs history page must not be alike.")
    need(!leaders.alike(
      "The quest page stays readable in light and dark mode on desktop and phone without horizontal overflow.",
      "The history page stays readable in light and dark mode on desktop and phone without horizontal overflow.",
    ), "Long notes differing only in quest page vs history page must not be alike.")
    need(!leaders.alike(
      "To test src/web/questpage.tsx with fake data, seed ichor.db, start the local server, and inspect desktop and phone views.",
      "To test src/web/history.tsx with fake data, seed ichor.db, start the local server, and inspect desktop and phone views.",
    ), "Long notes naming different source files must not be alike.")
    need(!leaders.alike(
      "To test the quest page, seed fake data in ichor.db, start the local server, open the browser in light and dark mode, and take screenshots.",
      "To test the history page, seed fake data in ichor.db, start the local server, open the browser in light and dark mode, and take screenshots.",
    ), "Long notes differing only in quest page vs history page with shared ichor.db must not be alike.")

    const p = c.project({ push: "alone" })
    let leaderPrompt1 = ""
    let judgePrompt2 = ""
    let questIdx = 0

    c.agent(byRole({
      leader: t => {
        questIdx++
        if (questIdx === 1) {
          leaderPrompt1 = t.message
          return json({
            summary: "Add notify.txt.",
            field: "notifications",
            hard: 1,
            tasks: [{ n: 1, title: "Add notify", brief: "Create notify.txt", role: "builder", done_means: "notify.txt exists", files: ["notify.txt"], after: [] }],
            tests: ["notify.txt exists"],
            ask: false,
          })
        }
        if (questIdx === 2) {
          // Unusable field (four words) must leave existing field untouched and never fail the plan.
          return json({
            summary: "Add badge.txt.",
            field: "This field has four words",
            hard: 1,
            tasks: [{ n: 1, title: "Add badge", brief: "Create badge.txt", role: "builder", done_means: "badge.txt exists", files: ["badge.txt"], after: [] }],
            tests: ["badge.txt exists"],
            ask: false,
            helped: [leaders.tag(firstNoteId)],
          })
        }
        if (questIdx === 3) {
          return json({
            summary: "Add page.txt.",
            field: "quest page",
            hard: 1,
            tasks: [{ n: 1, title: "Add page", brief: "Create page.txt", role: "builder", done_means: "page.txt exists", files: ["page.txt"], after: [] }],
            tests: ["page.txt exists"],
            ask: false,
          })
        }
        return json({
          summary: "Add deploy.txt.",
          field: "Something else",
          hard: 1,
          tasks: [{ n: 1, title: "Add deploy", brief: "Create deploy.txt", role: "builder", done_means: "deploy.txt exists", files: ["deploy.txt"], after: [] }],
          tests: ["deploy.txt exists"],
          ask: false,
        })
      },
      builder: t => {
        const file = `f-${questIdx}.txt`
        t.write(file, `ok ${questIdx}\n`)
        t.ship(`Add ${file}`)
        return json({ done: true, summary: `Created ${file}`, checks: [{ what: `cat ${file}`, passed: true, saw: `ok ${questIdx}` }] })
      },
      check: passCheck,
      judge: t => {
        if (questIdx === 1) {
          return json({
            passed: true,
            evidence: ["f-1.txt exists"],
            problems: [],
            learned: {
              memory: [p1a, p2a],
              skills: [{ name: "Bun isolation", text: "Always start isolated runs with process.execPath instead of the mise bun shim." }],
            },
          })
        }
        if (questIdx === 2) {
          judgePrompt2 = t.message
          return json({
            passed: true,
            evidence: ["f-2.txt exists"],
            problems: [],
            learned: {
              memory: [p1b, p2b],
              skills: [{ name: "Direct bun binary", text: "Always start isolated runs with process.execPath instead of the mise bun shim." }],
            },
          })
        }
        return json({ passed: true, evidence: [`f-${questIdx}.txt exists`], problems: [] })
      },
    }))

    // 1. A new Leader starts as General and gets its field from the plan.
    const q1 = c.post(p, { title: "Add push notifications", goal: "Notify the owner on delivery" })
    const hero1Before = c.store.get("leader", q1.hero!)!
    need(hero1Before.field === "General" && hero1Before.named === undefined, `New Leader must start with field General, got ${hero1Before.field} (${hero1Before.named}).`)
    const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
    need(leaderPrompt1.includes('"field":""') && leaderPrompt1.includes("your lasting field of work"), "Leader prompt must ask for field in PLAN_JSON.")
    const hero1After1 = c.store.get("leader", done1.hero!)!
    need(hero1After1.field === "Notifications" && hero1After1.named === "leader", `Expected field Notifications (leader), got ${hero1After1.field} (${hero1After1.named}).`)
    need(hero1After1.memory.length === 2, `Expected 2 notes after q1, got ${hero1After1.memory.length}.`)
    const firstNoteId = hero1After1.memory[0]!.id
    const secondNoteId = hero1After1.memory[1]!.id

    // Seed God memory with one note alike to p1a (must not be duplicated in Judge prompt) and one distinct note.
    const distinctGodNote = "Owner prefers terse one-line delivery notes."
    c.store.save("project", {
      ...c.store.get("project", p.id)!,
      memory: [
        { id: c.store.newId(), text: p1b, from: "the owner", at: Date.now() },
        { id: c.store.newId(), text: distinctGodNote, from: "the owner", at: Date.now() },
      ],
    })

    // 2. A second fitting quest gets the same Leader; Judge prompt shows known notes once; four notes become two.
    const q2 = c.post(c.store.get("project", p.id)!, { title: "Notification badge count", goal: "Show unread notification badge" })
    need(q2.hero === done1.hero, `Expected second fitting quest to pick the same Leader (${done1.hero}), got ${q2.hero}.`)
    const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
    need(judgePrompt2.includes("The Leader knows this already, do not say it again:"), "Judge prompt must include the Leader's known section.")
    need(judgePrompt2.includes("Never take this as proof."), "Judge prompt must tell the Judge not to take known notes as proof.")
    need(judgePrompt2.includes(p1a) && judgePrompt2.includes(p2a) && judgePrompt2.includes("Bun isolation"), "Judge prompt must list the Leader's notes and skill names.")
    need(judgePrompt2.split(p1a).length - 1 === 1 && judgePrompt2.split(p2a).length - 1 === 1, "Judge prompt must not send any Leader note twice.")
    need(!judgePrompt2.includes(p1b), "Judge prompt must not send a God note that is alike to a Leader note already listed.")
    need(judgePrompt2.includes(distinctGodNote), "Judge prompt must still include distinct God memory.")

    const hero1After2 = c.store.get("leader", done2.hero!)!
    need(hero1After2.field === "Notifications", `Unusable plan field must not overwrite Notifications, got ${hero1After2.field}.`)
    need(hero1After2.memory.length === 2, `Liv's four notes must become two, got ${hero1After2.memory.length}: ${JSON.stringify(hero1After2.memory.map(m => m.text))}`)
    const m1 = hero1After2.memory.find(m => m.id === firstNoteId)
    const m2 = hero1After2.memory.find(m => m.id === secondNoteId)
    need(m1 && m1.text === p1b && !!m1.used, `Pair one must keep the longer text with old id and used, got ${JSON.stringify(m1)}.`)
    need(m2 && m2.text === (p2b.length > p2a.length ? p2b : p2a), `Pair two must keep the longer text with old id, got ${JSON.stringify(m2)}.`)
    need(hero1After2.skills.length === 1, `Alike skill under another name must not duplicate, got ${hero1After2.skills.length}.`)

    // Existing doubles already stored on a Leader are joined on delivered() too.
    const dupHero = c.store.save("leader", {
      id: c.store.newId(), project: p.id, name: "Liv", field: "General", avatar: 2, xp: 0, level: 1, delivered: 0,
      memory: [
        { id: "old-1", text: p1a, from: "quest 1", at: 100, used: 500 },
        { id: "old-2", text: p2a, from: "quest 2", at: 200 },
        { id: "old-3", text: p1b, from: "quest 3", at: 300 },
        { id: "old-4", text: p2b, from: "quest 4", at: 400 },
      ],
      skills: [], at: 100,
    })
    const fakeDoneQ = c.store.save("quest", { id: c.store.newId(), n: 901, project: p.id, title: "Join doubles", goal: "Join existing doubles", hero: dupHero.id, state: "delivered", round: 1, at: Date.now(), closed: true, cleaned: true })
    leaders.delivered(fakeDoneQ, { memory: [] })
    const joinedHero = c.store.get("leader", dupHero.id)!
    need(joinedHero.memory.length === 2 && joinedHero.memory[0]!.id === "old-1" && joinedHero.memory[0]!.text === p1b && joinedHero.memory[0]!.used === 500,
      `Existing doubles on a Leader must be joined keeping longer text, old id and used: ${JSON.stringify(joinedHero.memory)}`)

    // God's memory uses alike() in god.apply().
    const godNote = god.wish(c.store.get("project", p.id)!, { text: "Remember the bun shim rule." })
    const godRun = { server: "alpha", thread: "thr-god-mem", link: "t3://trial/thr-god-mem", model: defaultModels.god, started: Date.now() }
    god.apply(c.store.get("project", p.id)!, undefined, [godNote], {
      reply: "Noted.", asks: false, notes: [{ id: godNote.id.slice(-6), became: "answer" }],
      remember: [p1a, "Never push straight to production without checks."],
    }, godRun)
    const projMem = c.store.get("project", p.id)!.memory ?? []
    need(projMem.filter(m => leaders.alike(m.text, p1a)).length === 1, `God memory must dedupe alike notes, got ${JSON.stringify(projMem)}.`)
    need(projMem.some(m => m.text === "Never push straight to production without checks."), "God memory must keep distinct notes.")

    // 3. A wrong old field (e.g. Nothing) is corrected with the Leader's next quest.
    const wrongOld = c.store.save("leader", {
      id: c.store.newId(), project: p.id, name: "Bram", field: "Nothing", avatar: 3, xp: 0, level: 1, delivered: 1, memory: [], skills: [], at: 100,
    })
    const q3 = c.post(c.store.get("project", p.id)!, { title: "Improve quest page", goal: "Show timeline on quest page", hero: wrongOld.name })
    need(q3.hero === wrongOld.id, `Expected named Leader Bram, got ${q3.hero}.`)
    await c.waitFor(q3.id, x => x.state === "delivered" && !!x.cleaned)
    const wrongFixed = c.store.get("leader", wrongOld.id)!
    need(wrongFixed.field === "Quest page" && wrongFixed.named === "leader", `Wrong old field must be corrected to Quest page, got ${wrongFixed.field} (${wrongFixed.named}).`)

    // 4. A field named by the owner stays untouched by the plan.
    const ownerNamed = c.store.save("leader", {
      id: c.store.newId(), project: p.id, name: "Cass", field: "Deployments", named: "owner", avatar: 4, xp: 0, level: 1, delivered: 1, memory: [], skills: [], at: 100,
    })
    const q4 = c.post(c.store.get("project", p.id)!, { title: "Fix deploy script", goal: "Harden deployment rollout", hero: ownerNamed.name })
    need(q4.hero === ownerNamed.id, `Expected named Leader Cass, got ${q4.hero}.`)
    await c.waitFor(q4.id, x => x.state === "delivered" && !!x.cleaned)
    const ownerKept = c.store.get("leader", ownerNamed.id)!
    need(ownerKept.field === "Deployments" && ownerKept.named === "owner", `Owner-named field must stay Deployments, got ${ownerKept.field} (${ownerKept.named}).`)

    // 5. heroFor order: short field words (CLI, God, web), multi-word field, busy-1 clear fit, fresh General vs new, common words do not match.
    const p2 = c.project({ push: "alone" })
    const lCli = c.store.save("leader", { id: c.store.newId(), project: p2.id, name: "Ada", field: "CLI", named: "leader", avatar: 1, xp: 0, level: 1, delivered: 1, memory: [], skills: [], at: 10 })
    const lPage = c.store.save("leader", { id: c.store.newId(), project: p2.id, name: "Elin", field: "Quest page", named: "leader", avatar: 2, xp: 0, level: 1, delivered: 1, memory: [], skills: [], at: 20 })
    const lGen = c.store.save("leader", { id: c.store.newId(), project: p2.id, name: "Faro", field: "General", avatar: 3, xp: 0, level: 1, delivered: 0, memory: [], skills: [], at: 30 })

    // Short field word "CLI" matches free CLI Leader, and a second CLI quest while busy with 1 quest also goes to CLI Leader.
    const qCli1 = c.store.save("quest", { id: c.store.newId(), n: 910, project: p2.id, title: "Fix CLI state", goal: "CLI prints active quests", state: "posted", round: 1, at: Date.now() })
    const hCli1 = leaders.heroFor(p2, qCli1)
    c.store.save("quest", { ...qCli1, hero: hCli1.id, state: "working" })
    need(hCli1.id === lCli.id, `Expected CLI Leader for CLI quest, got ${hCli1.name} (${hCli1.field}).`)

    const qCli2 = c.store.save("quest", { id: c.store.newId(), n: 911, project: p2.id, title: "Add CLI flag", goal: "CLI accepts --json", state: "posted", round: 1, at: Date.now() })
    const hCli2 = leaders.heroFor(p2, qCli2)
    c.store.save("quest", { ...qCli2, hero: hCli2.id, state: "working" })
    need(hCli2.id === lCli.id, `Busy CLI Leader holding 1 quest must take a second CLI quest, got ${hCli2.name}.`)

    // A third CLI quest must NOT overload the CLI Leader holding 2 quests; it uses the free fresh General Leader instead.
    const qCli3 = c.store.save("quest", { id: c.store.newId(), n: 912, project: p2.id, title: "CLI help text", goal: "Update CLI help", state: "posted", round: 1, at: Date.now() })
    const hCli3 = leaders.heroFor(p2, qCli3)
    c.store.save("quest", { ...qCli3, hero: hCli3.id, state: "working" })
    need(hCli3.id === lGen.id, `Third CLI quest must pick free General with nothing learned, got ${hCli3.name}.`)

    // Multi-word "Quest page" matches when both words appear, NOT when only "quest" appears.
    const qUnrelated = c.store.save("quest", { id: c.store.newId(), n: 913, project: p2.id, title: "Deliver a quest faster", goal: "Make each quest finish sooner", state: "posted", round: 1, at: Date.now() })
    const hUnrelated = leaders.heroFor(p2, qUnrelated)
    c.store.save("quest", { ...qUnrelated, hero: hUnrelated.id, state: "working" })
    need(hUnrelated.id !== lPage.id && hUnrelated.field === "General", `Generic word 'quest' must not fit Quest page; expected a newly recruited General, got ${hUnrelated.name} (${hUnrelated.field}).`)

    const qPage = c.store.save("quest", { id: c.store.newId(), n: 914, project: p2.id, title: "Quest page layout", goal: "Show duration on the quest page", state: "posted", round: 1, at: Date.now() })
    const hPage = leaders.heroFor(p2, qPage)
    need(hPage.id === lPage.id, `Expected Quest page Leader when both words appear, got ${hPage.name} (${hPage.field}).`)
    c.store.save("project", { ...p2, archived: Date.now() })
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

  await scenario("a delivery says in two lines what is different", async c => {
    need(prompts.GOD.length < 1_200, `GOD prompt must stay under 1,200 chars, got ${prompts.GOD.length}.`)
    need(/repeat plans/i.test(prompts.GOD), "GOD prompt must say not to repeat plans.")

    const asker = c.project({ name: "AskerGod" })
    const p = c.project({ name: "BuilderApp", push: "ask" })
    const planSentinel = "PLAN_SENTINEL_NEVER_IN_DELIVERY"
    const longBuilt = "Added the two-line delivery summary for finished quests.\nIncluded the look line so you jump straight there. " + "extra ".repeat(40) + "tail"
    const longLook = "Open https://ichor.example.test/workspaces/builder-app/quests/very-long-path-segment-for-testing\nwith " + "segment ".repeat(35) + "end"

    // 1) Long built + look with line breaks, push? -> delivered, plus asking God.
    c.agent(byRole({
      leader: json({
        summary: planSentinel,
        hard: 1,
        tasks: [{ n: 1, title: "Add feature", brief: "Write feat.txt", role: "builder", done_means: "feat.txt exists", files: ["feat.txt"], after: [] }],
        tests: ["feat.txt exists"],
        ask: false,
      }),
      builder: t => {
        t.write("feat.txt", "v1\n")
        t.ship("Add feat.txt")
        return json({ done: true, summary: "Wrote feat.txt.", checks: [{ what: "cat feat.txt", passed: true, saw: "v1" }] })
      },
      check: passCheck,
      judge: json({ passed: true, built: longBuilt, look: longLook, evidence: ["feat.txt verified"], problems: [] }),
    }))

    const q1 = c.post(p, { title: "Ship feature", goal: "feat.txt exists", by: asker.id })
    const waitPush = await c.waitFor(q1.id, x => x.state === "push?")
    need(!!waitPush.look && !waitPush.look.includes("\n"), `Expected cleaned single-line q.look, got: ${JSON.stringify(waitPush.look)}`)
    const pushMsg = c.store.all("message").find(m => m.id.startsWith(`push-${q1.id}-`))
    need(pushMsg, "Expected push message for q1.")
    const pushLines = pushMsg.text.split("\n")
    need(pushLines.length === 2 && pushLines.every(l => l.length <= 200), `Expected 2 push lines <= 200 chars, got: ${JSON.stringify(pushLines)}`)
    need(!pushMsg.text.includes(planSentinel), "Push message must not include plan summary.")

    c.act(waitPush, "push")
    await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)

    const doneMsg = c.store.all("message").find(m => m.id.startsWith(`done-${q1.id}-`))
    need(doneMsg, "Expected done message for q1.")
    const doneLines = doneMsg.text.split("\n")
    need(doneLines.length === 2, `Expected 2 delivery lines, got ${doneLines.length}: ${JSON.stringify(doneMsg.text)}`)
    need(doneLines[0]!.length <= 200 && doneLines[1]!.length <= 200, `Each line must be <= 200 chars: ${doneLines.map(l => l.length).join(", ")}`)
    need(doneLines[0]!.startsWith(`Quest ${q1.n} is delivered: Added the two-line delivery summary for finished quests.`), `Line 1 must start with Quest N is delivered and built: ${doneLines[0]}`)
    need(doneLines[0]!.includes("Included the look line so you jump straight there.") && !doneLines[0]!.includes("extra"), `Multi-sentence built should take whole sentences that fit: ${doneLines[0]}`)
    need(doneLines[1]!.startsWith("Open https://ichor.example.test/") && doneLines[1]!.endsWith("…"), `Long look must be cut at a word with ellipsis: ${doneLines[1]}`)
    need(!doneMsg.text.includes(planSentinel), `Delivery message must not include plan summary: ${doneMsg.text}`)

    const toldMsg = c.store.get("message", `told-${q1.id}`)
    need(toldMsg && toldMsg.project === asker.id, "Expected delivery message to asking God.")
    const toldLines = toldMsg.text.split("\n")
    need(toldLines.length === 2 && toldLines[0]!.length <= 200 && toldLines[1]!.length <= 200, `Asking-God message must be 2 lines <= 200 chars: ${JSON.stringify(toldLines)}`)
    need(toldLines[0]!.startsWith(`${p.name}: Quest ${q1.n} is delivered: Added the two-line delivery summary for finished quests.`), `Asking-God line 1 wrong: ${toldLines[0]}`)
    need(toldLines[1] === doneLines[1], `Asking-God line 2 must match delivery line 2: ${toldLines[1]}`)
    need(!toldMsg.text.includes(planSentinel), "Asking-God message must not include plan summary.")

    // 2) Re-judging without look clears the old look and uses the fixed second line.
    let judgeRound = 0
    c.agent(byRole({
      leader: json({
        summary: planSentinel,
        hard: 1,
        tasks: [{ n: 1, title: "Write note", brief: "Write note.txt", role: "builder", done_means: "note.txt exists", files: ["note.txt"], after: [] }],
        tests: ["note.txt exists"],
        ask: false,
      }),
      builder: t => {
        t.write("note.txt", `${t.title}\n`)
        t.ship("Write note.txt")
        return json({ done: true, summary: "Wrote note.txt.", checks: [{ what: "cat note.txt", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: () => {
        judgeRound++
        return judgeRound === 1
          ? json({ passed: true, built: "Added note.txt.", look: "Open /notes", evidence: ["note.txt exists"], problems: [] })
          : json({ passed: true, built: "Updated note.txt.", look: "", evidence: ["note.txt updated"], problems: [] })
      },
    }))

    const q2 = c.post(p, { title: "Update notes", goal: "note.txt exists" })
    const push2a = await c.waitFor(q2.id, x => x.state === "push?")
    need(push2a.look === "Open /notes", `Expected look after first pass, got ${JSON.stringify(push2a.look)}`)
    quests.add(push2a, "Also update note.txt once more.")
    const push2b = await c.waitFor(q2.id, x => x.state === "push?" && judgeRound === 2)
    need(push2b.look === undefined, `Expected second pass without look to clear old look, got ${JSON.stringify(push2b.look)}`)
    c.act(push2b, "push")
    await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
    const done2 = c.store.all("message").find(m => m.id.startsWith(`done-${q2.id}-`))
    need(done2, "Expected done message for q2.")
    const lines2 = done2.text.split("\n")
    need(lines2.length === 2 && lines2[0] === `Quest ${q2.n} is delivered: Updated note.txt.` && lines2[1] === "Open the quest to see the proof.",
      `Without look, expected fixed second line, got: ${JSON.stringify(lines2)}`)

    // 3) Direct checks of deliveryMessage: without anything built -> title; single long sentence -> cut at word with ellipsis; asking God within 200 chars.
    const noBuilt = quests.deliveryMessage({ n: 9, title: "Clean up caches", built: "", look: "" }, [])
    need(noBuilt === "Quest 9 is delivered: Clean up caches\nOpen the quest to see the proof.", `Without built expected title, got: ${JSON.stringify(noBuilt)}`)

    const oneLong = quests.deliveryMessage(
      { n: 10, title: "Title", built: "Refactored " + "modules ".repeat(40) + "end", look: "Visit\n/history " + "deep ".repeat(50) },
      [],
      "WorkspaceName",
    )
    const oneLongLines = oneLong.split("\n")
    need(oneLongLines.length === 2 && oneLongLines[0]!.length <= 200 && oneLongLines[1]!.length <= 200,
      `Expected <= 200 chars per line, got ${oneLongLines.map(l => l.length).join(", ")}`)
    need(oneLongLines[0]!.startsWith("WorkspaceName: Quest 10 is delivered: Refactored ") && oneLongLines[0]!.endsWith("…") && !oneLongLines[0]!.endsWith(" …"),
      `Expected word-cut with ellipsis on line 1, got: ${oneLongLines[0]}`)
    need(oneLongLines[1]!.startsWith("Visit /history ") && oneLongLines[1]!.endsWith("…") && !oneLongLines[1]!.endsWith(" …"),
      `Expected word-cut with ellipsis on line 2, got: ${oneLongLines[1]}`)
  })

  await scenario("failed check goes back to builder in same thread and only checked commit is merged", async c => {
    const p = c.project({ push: "alone" })
    let builderThread = "", builderBranch = "", checkedCommit = "", builderWorktree = "", t1Checks = 0
    c.agent(byRole({
      leader: json({
        summary: "Write calc.txt with 42 and extra.txt.",
        hard: 1,
        tasks: [
          { n: 1, title: "Write calc", brief: "Write 42 to calc.txt", role: "builder", done_means: "calc.txt says 42", files: ["calc.txt"], after: [] },
          { n: 2, title: "Write extra", brief: "Write ok to extra.txt", role: "builder", done_means: "extra.txt says ok", files: ["extra.txt"], after: [1] },
        ],
        tests: ["calc.txt says 42"],
        ask: false,
      }),
      builder: t => {
        if (t.title.includes("Write extra")) {
          t.write("extra.txt", "ok\n")
          t.ship("Write extra.txt")
          return json({ done: true, summary: "Wrote extra.txt", checks: [{ what: "cat extra.txt", passed: true, saw: "ok" }] })
        }
        if (t.turn === 1) {
          builderThread = t.thread
          builderBranch = t.branch
          builderWorktree = t.worktree
          t.write("calc.txt", "41\n")
          t.ship("Write 41")
          return json({ done: true, summary: "Wrote calc.txt (41)", checks: [{ what: "cat calc.txt", passed: true, saw: "41" }] })
        }
        need(t.thread === builderThread && t.turn === 2, `Expected repair in same thread (${builderThread}, turn 2), got ${t.thread} turn ${t.turn}.`)
        need(t.message.includes("calc.txt says 41 instead of 42"), "Builder must receive the check's failure reason.")
        t.write("calc.txt", "42\n")
        checkedCommit = t.ship("Fix calc.txt to 42")
        return json({ done: true, summary: "Fixed calc.txt to 42", checks: [{ what: "cat calc.txt", passed: true, saw: "42" }] })
      },
      check: t => {
        if (t.title.includes("[T2][CHECK]")) return passCheck
        t1Checks++
        if (t1Checks === 1) {
          need(t.title.includes("[CHECK]"), `Expected [CHECK] title, got ${t.title}.`)
          need(t.model === defaultModels.helper, `Expected helper model, got ${t.model}.`)
          return json({ passed: false, checks: [{ what: "cat calc.txt", passed: false, saw: "41" }], problems: ["calc.txt says 41 instead of 42"] })
        }
        // Simulate an extra commit pushed to the builder's branch AFTER t.commit was resolved.
        writeFileSync(join(builderWorktree, "unverified.txt"), "should not be merged\n")
        gitCmd(["add", "unverified.txt"], builderWorktree)
        gitCmd(["commit", "-q", "-m", "Late unverified push"], builderWorktree)
        gitCmd(["push", "-q", "origin", `HEAD:${builderBranch}`], builderWorktree)
        return json({ passed: true, checks: [{ what: "cat calc.txt", passed: true, saw: "42" }], problems: [] })
      },
      judge: json({ passed: true, evidence: ["calc.txt says 42"], problems: [] }),
    }))
    const q = c.post(p, { title: "Calculate 42", goal: "calc.txt says 42" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    const task = c.tasks(q.id).find(t => t.n === 1)
    need(task && task.commit === checkedCommit, `Expected task.commit ${checkedCommit}, saw ${task?.commit}.`)
    need(task.checked && task.checked.length > 0, "Expected task.checked summary.")
    need(task.tried?.length === 1 && task.tried[0]!.includes("41 instead of 42"), "task.tried must record the failed check.")
    need(done.events?.some(e => e.what === "again" && e.cause === "fault" && e.why?.includes("41 instead of 42")), "Quest events must record 'again' with cause='fault' and reason.")
    const begunEvents = (done.events ?? []).filter(e => e.what === "begun" && e.n === 1)
    need(begunEvents.length === 2 && begunEvents.every(e => !!e.server && !!e.model), `Expected 2 begun events with server and model (including sendBack), got ${JSON.stringify(begunEvents)}.`)
    need(done.events?.some(e => e.what === "leader" && !!e.server && !!e.model), "Expected leader event with server and model.")
    need(done.events?.some(e => e.what === "check" && e.n === 1 && !!e.server && !!e.model), "Expected check event with server and model.")
    need(done.events?.some(e => e.what === "judge" && !!e.server && !!e.model), "Expected judge event with server and model.")
    const pastFault = assertPartsAddUp(done, c.tasks(q.id))
    need(pastFault.again.some(a => a.cause === "fault"), "past().again must contain cause='fault'.")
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
          replanSawFailed = t.message.includes("approach A broke")
            && t.message.includes("approach A still broke")
            && t.message.includes("Created keep.txt")
            && t.message.includes("Create risky.txt via approach A")
            && t.message.includes("risky.txt passes")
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
    need(stuck.events?.some(e => e.what === "stuck" && e.cause === "plans"), `Expected stuck event with cause="plans", got ${JSON.stringify(stuck.events?.filter(e => e.what === "stuck"))}`)
    const stuckMsg = c.store.all("message").find(m => m.id.startsWith(`stuck-${q.id}-`))
    need(stuckMsg?.text === `Quest ${q.n}: ${q.title} — ${statusMod.line(statusMod.say(stuck, c.tasks(q.id)))}`, `Expected stuck chat message to use status.ts, got: ${stuckMsg?.text}`)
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
      need(done.events?.some(e => e.what === "lost" && e.who === "task" && e.n === 1 && e.cause === "server"), "Lost server must emit lost event with cause='server'.")
      const serverBeguns = (done.events ?? []).filter(e => e.what === "begun" && e.n === 1)
      need(serverBeguns.length === 2 && serverBeguns[0]!.server !== serverBeguns[1]!.server, `Expected 2 begun events across servers after lost, got ${JSON.stringify(serverBeguns)}.`)
      const pastServer = assertPartsAddUp(done, c.tasks(q.id))
      need(pastServer.again.some(a => a.cause === "server"), "past().again must contain cause='server'.")
    } finally {
      if (firstServer && !c.store.get("server", firstServer)) {
        c.store.save("server", { id: firstServer, ssh: null, on: true })
        c.store.show("server", { id: firstServer, ssh: null, on: true, load: freshLoad() })
      }
    }
  })

  await scenario("limit hit parks worktree automatically and continues on fallback model", async c => {
    const fallbackModel = "claudeAgent/claude-sonnet-5-5:medium"
    const p = c.project({ push: "alone", fallback: "auto", allowed: { party: [fallbackModel], judge: [fallbackModel] } })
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
      const doneLim = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
      need(sawParked, "Limit hit must park the worktree before switching to the fallback model.")
      need(secondModel === fallbackModel, `Expected fallback model ${fallbackModel}, got ${secondModel}.`)
      need(c.mainFile(p, "lim.txt") === "before-limit\nafter-limit\n", "lim.txt must contain both parts.")
      need(doneLim.events?.some(e => e.what === "lost" && e.who === "task" && e.n === 1 && e.cause === "limit"), "Limit hit must emit lost event with cause='limit'.")
      const limBeguns = (doneLim.events ?? []).filter(e => e.what === "begun" && e.n === 1)
      need(limBeguns.length === 2 && limBeguns[1]!.model === fallbackModel, `Expected 2 begun events with fallback model, got ${JSON.stringify(limBeguns)}.`)
      const pastLim = assertPartsAddUp(doneLim, c.tasks(q.id))
      need(pastLim.again.some(a => a.cause === "limit"), "past().again must contain cause='limit'.")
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
    let t1Checks = 0
    c.agent(byRole({
      leader: json({
        summary: "Write note.txt and extra.txt.",
        hard: 1,
        tasks: [
          { n: 1, title: "Write note", brief: "Create note.txt", role: "builder", done_means: "note.txt exists", files: ["note.txt"], after: [] },
          { n: 2, title: "Write extra", brief: "Create extra.txt", role: "builder", done_means: "extra.txt exists", files: ["extra.txt"], after: [1] },
        ],
        tests: ["note.txt exists"],
        ask: false,
      }),
      builder: t => {
        const file = t.title.includes("extra") ? "extra.txt" : "note.txt"
        t.write(file, file === "note.txt" ? "hello\n" : "ok\n")
        t.ship(`Add ${file}`)
        return json({ done: true, summary: `Created ${file}`, checks: [{ what: `cat ${file}`, passed: true, saw: file === "note.txt" ? "hello" : "ok" }] })
      },
      check: t => {
        if (t.title.includes("[T2][CHECK]")) return passCheck
        t1Checks++
        return t1Checks === 1 ? "Looks good to me, forgot JSON!" : "Still no usable JSON block here."
      },
      judge: json({ passed: true, evidence: ["note.txt exists and says hello"], problems: [] }),
    }))
    const q = c.post(p, { title: "Unusable check answers", goal: "note.txt exists on main" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    const checks = c.turns.filter(t => t.title.includes("[T1][CHECK]"))
    need(checks.length === 2, `Expected 2 helper check attempts for T1, saw ${checks.length}.`)
    const task = c.tasks(q.id).find(t => t.n === 1)
    need(task?.state === "done" && !!task.checked && /nobody else checked/i.test(task.checked), `Expected task.checked note, got: ${task?.checked}`)
    need(done.state === "delivered" && c.mainFile(p, "note.txt") === "hello\n", "Quest must still go to Judge and deliver.")
    need(done.events?.filter(e => e.what === "lost" && e.who === "check" && e.cause === "answer").length === 2, "Unusable check answers must emit lost events with cause='answer'.")
    const pastAns = assertPartsAddUp(done, c.tasks(q.id))
    need(pastAns.again.some(a => a.who === "check" && a.cause === "answer"), "past().again must record check answer loss.")
  })

  await scenario("overlapping quests wait and then start from the newer main", async c => {
    // Check overlap threshold rules directly: folder coverage and 1-of-12 non-overlap.
    need(!leaders.sharedFiles(["src/a.ts"], Array.from({ length: 12 }, (_, i) => i === 0 ? "src/a.ts" : `src/f${i}.ts`)).much, "One file shared with a plan of 12 must hold up nobody.")
    const folderOverlap = leaders.sharedFiles(["./src/web/"], ["src/web/a.tsx", "src/web/b.tsx", "src/web/c.tsx"])
    need(folderOverlap.much && folderOverlap.files.length === 3, `Folder must cover files inside it, got ${JSON.stringify(folderOverlap)}.`)

    const shared = ["src/quests.ts", "src/god.ts", "src/prompts.ts", "src/leaders.ts"]
    const p = c.project({ push: "alone" }, { "src/quests.ts": "v0\n", "src/god.ts": "v0\n", "src/prompts.ts": "v0\n", "src/leaders.ts": "v0\n" })
    let releaseQ1!: () => void
    const q1Gate = new Promise<void>(r => { releaseQ1 = r })
    let q1BuilderStarted = false, q2SawNewMain = false, q2SawPromptNote = false, q2BuilderStarted = false

    c.agent(byRole({
      leader: t => {
        const first = t.title.includes("[Q") && t.message.includes("First quest")
        return json({
          summary: first ? "First quest touches shared files." : "Second quest touches the same files.",
          hard: 2,
          tasks: [{ n: 1, title: first ? "First edit" : "Second edit", brief: first ? "Update src/quests.ts for Q1" : "Update src/quests.ts for Q2", role: "builder", done_means: "src/quests.ts updated", files: shared, after: [] }],
          tests: ["src/quests.ts updated"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("First edit")) {
          q1BuilderStarted = true
          await q1Gate
          t.write("src/quests.ts", "from-q1\n")
          t.ship("Q1 change")
          return json({ done: true, summary: "Q1 updated src/quests.ts", checks: [{ what: "cat src/quests.ts", passed: true, saw: "from-q1" }] })
        }
        q2BuilderStarted = true
        q2SawNewMain = readFileSync(join(t.worktree, "src/quests.ts"), "utf8") === "from-q1\n"
        q2SawPromptNote = /Quest \d+ changed the same files since this plan was made/i.test(t.message)
        t.write("src/quests.ts", `${readFileSync(join(t.worktree, "src/quests.ts"), "utf8")}from-q2\n`)
        t.ship("Q2 change")
        return json({ done: true, summary: "Q2 updated src/quests.ts", checks: [{ what: "cat src/quests.ts", passed: true, saw: "from-q1 from-q2" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["src/quests.ts looks right"], problems: [] }),
    }))

    const q1 = c.post(p, { title: "First quest", goal: "First quest writes from-q1 to src/quests.ts" })
    await c.waitUntil("Q1 builder starts", () => q1BuilderStarted && c.store.get("quest", q1.id)?.ready !== undefined)

    const q2 = c.post(p, { title: "Second quest", goal: "Second quest appends from-q2 to src/quests.ts" })
    const waiting = await c.waitFor(q2.id, x => x.state === "working" && !!x.behind?.includes(q1.n))
    need(waiting.why === `Comes after quest ${q1.n}: both change src/quests.ts and 3 more.`, `Unexpected behind why: ${waiting.why}`)
    need(!q2BuilderStarted, "Later quest must not start any task while waiting.")
    need(c.store.all("tavern").some(m => m.project === p.id && m.kind === "ichor" && m.text.includes(`Quest ${q1.n} and quest ${q2.n}`)), "Tavern overlap note must stay.")

    // Repeated ticks while waiting must not save the waiting quest again.
    let extraSaves = 0
    const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.id === q2.id) extraSaves++ })
    for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(25) }
    off()
    need(extraSaves === 0, `Expected 0 saves while waiting, saw ${extraSaves}.`)
    need(!q2BuilderStarted, "Later quest must still not start while Q1 runs.")

    releaseQ1()
    await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
    const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
    need(q2SawNewMain, "Later quest must start from the newer main branch containing Q1's commit.")
    need(q2SawPromptNote, "Later quest's task prompt must say that quest N changed the same files since the plan was made.")
    need(!done2.behind?.length, "behind must be cleared once running/delivered.")
    need(c.mainFile(p, "src/quests.ts") === "from-q1\nfrom-q2\n", `Expected combined changes on main, got: ${c.mainFile(p, "src/quests.ts")}`)
    const qWaits = (done2.events ?? []).filter(e => e.what === "waits" && e.cause === "quest")
    need(qWaits.length === 1 && done2.events?.some(e => e.what === "on"), `Expected 1 waits(quest) and on event, got ${JSON.stringify(done2.events?.filter(e => e.what === "waits" || e.what === "on"))}.`)
    const pastQ2 = assertPartsAddUp(done2, c.tasks(q2.id))
    need(pastQ2.parts.quest > 0, `Expected positive quest wait time, got ${pastQ2.parts.quest}.`)
  })

  await scenario("overlapping quest starts immediately with anyway", async c => {
    const shared = ["a.ts", "b.ts", "c.ts"]
    const p = c.project({ push: "alone" }, { "a.ts": "0\n", "b.ts": "0\n", "c.ts": "0\n" })
    let releaseQ1!: () => void
    const q1Gate = new Promise<void>(r => { releaseQ1 = r })
    let q1Started = false, q2Started = false

    c.agent(byRole({
      leader: t => {
        const first = t.message.includes("Q1 anyway")
        return json({
          summary: first ? "Q1 plan." : "Q2 plan.",
          hard: 2,
          tasks: [{ n: 1, title: first ? "Task Q1" : "Task Q2", brief: first ? "Edit a.ts" : "Edit b.ts", role: "builder", done_means: "file updated", files: shared, after: [] }],
          tests: ["file updated"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("Task Q1")) {
          q1Started = true
          await q1Gate
          t.write("a.ts", "1\n")
          t.ship("Q1 a.ts")
          return json({ done: true, summary: "Updated a.ts", checks: [{ what: "cat a.ts", passed: true, saw: "1" }] })
        }
        q2Started = true
        t.write("b.ts", "2\n")
        t.ship("Q2 b.ts")
        return json({ done: true, summary: "Updated b.ts", checks: [{ what: "cat b.ts", passed: true, saw: "2" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["looks good"], problems: [] }),
    }))

    const q1 = c.post(p, { title: "Q1 anyway", goal: "Q1 anyway updates a.ts" })
    await c.waitUntil("Q1 starts", () => q1Started && c.store.get("quest", q1.id)?.ready !== undefined)
    const q2 = c.post(p, { title: "Q2 anyway", goal: "Q2 anyway updates b.ts" })
    const waiting = await c.waitFor(q2.id, x => x.state === "working" && !!x.behind?.includes(q1.n))
    need(!q2Started, "Q2 must wait before anyway.")

    c.act(waiting, "anyway")
    await c.waitUntil("Q2 starts while Q1 is still running", () => q2Started)
    need(c.store.get("quest", q1.id)?.state === "working", "Q1 must still be working when Q2 starts via anyway.")
    releaseQ1()
    await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
    await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
    need(c.mainFile(p, "a.ts") === "1\n" && c.mainFile(p, "b.ts") === "2\n", "Both quests must deliver.")
  })

  await scenario("two overlapping quests side by side", async c => {
    const roleOf = (title: string): "leader" | "builder" | "check" | "repair" | "judge" => {
      if (title.includes("[LEADER]")) return "leader"
      if (title.includes("[JUDGE")) return "judge"
      if (title.includes("[CHECK]") || title.includes("[HELPER]")) return "check"
      if (title.includes("[REPAIR]")) return "repair"
      return "builder"
    }
    const tally = (turns: RecordedTurn[]) => {
      const by = { leader: 0, builder: 0, check: 0, repair: 0, judge: 0 }
      let chars = 0
      for (const t of turns) {
        by[roleOf(t.title)]++
        chars += t.message.length
      }
      const sum = by.leader + by.builder + by.check + by.repair + by.judge
      return { by, sum, chars }
    }
    const runPair = async (mode: "clean" | "conflict") => {
      const startTurns = c.turns.length
      const seed = mode === "clean"
        ? { "shared.txt": "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n" }
        : { "shared.txt": "header\n" }
      const p = c.project({ push: "alone" }, seed)
      let releaseA!: () => void, releaseB1!: () => void
      const b1Started = new Promise<void>(r => { releaseA = r })
      const aReachedMain = new Promise<void>(r => { releaseB1 = r })

      c.agent(byRole({
        leader: t => {
          const isA = t.message.includes("Quest A side")
          return json({
            summary: isA ? "Quest A updates a1, a2 and shared.txt." : "Quest B updates b1, b2 and shared.txt.",
            hard: 1,
            tasks: isA
              ? [
                  { n: 1, title: "A step one", brief: "Write a1.txt", role: "builder", done_means: "a1.txt exists", files: ["a1.txt", "a3.txt", "a4.txt"], after: [] },
                  { n: 2, title: "A step two", brief: "Update shared.txt and write a2.txt", role: "builder", done_means: "shared.txt has from-A and a2.txt exists", files: ["shared.txt", "a2.txt"], after: [1] },
                ]
              : [
                  { n: 1, title: "B step one", brief: "Write b1.txt", role: "builder", done_means: "b1.txt exists", files: ["b1.txt", "b3.txt", "b4.txt"], after: [] },
                  { n: 2, title: "B step two", brief: "Update shared.txt and write b2.txt", role: "builder", done_means: "shared.txt has from-B and b2.txt exists", files: ["shared.txt", "b2.txt"], after: [1] },
                ],
            tests: ["All files and both edits in shared.txt exist"],
            ask: false,
          })
        },
        builder: async t => {
          if (t.title.includes("A step one")) {
            await b1Started
            t.write("a1.txt", "a1\n")
            t.ship("Add a1.txt")
            return json({ done: true, summary: "Created a1.txt", checks: [{ what: "cat a1.txt", passed: true, saw: "a1" }] })
          }
          if (t.title.includes("A step two")) {
            const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
            const next = mode === "clean" ? cur.replace("l1\n", "from-A\n") : `${cur}from-A\n`
            t.write("shared.txt", next)
            t.write("a2.txt", "a2\n")
            t.ship("Quest A shared.txt and a2.txt")
            return json({ done: true, summary: "Updated shared.txt and created a2.txt", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A" }] })
          }
          if (t.title.includes("B step one")) {
            releaseA()
            await aReachedMain
            t.write("b1.txt", "b1\n")
            t.ship("Add b1.txt")
            return json({ done: true, summary: "Created b1.txt", checks: [{ what: "cat b1.txt", passed: true, saw: "b1" }] })
          }
          const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
          const next = mode === "clean" ? cur.replace("l10\n", "from-B\n") : `${cur}from-B\n`
          t.write("shared.txt", next)
          t.write("b2.txt", "b2\n")
          t.ship("Quest B shared.txt and b2.txt")
          return json({ done: true, summary: "Updated shared.txt and created b2.txt", checks: [{ what: "cat shared.txt", passed: true, saw: "from-B" }] })
        },
        check: passCheck,
        repair: t => {
          t.git("fetch", "-q", "origin")
          try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
          t.write("shared.txt", "header\nfrom-A\nfrom-B\n")
          t.ship("Merge origin/main keeping both sides")
          return json({ done: true, summary: "Merged origin/main keeping both sides", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A from-B" }] })
        },
        judge: json({ passed: true, evidence: ["Both files and shared.txt verified"], problems: [] }),
      }))

      const qA = c.post(p, { title: `Quest A side (${mode})`, goal: "Quest A side adds a1.txt, a2.txt and from-A in shared.txt" })
      const qB = c.post(p, { title: `Quest B side (${mode})`, goal: "Quest B side adds b1.txt, b2.txt and from-B in shared.txt" })
      const doneA = await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      releaseB1()
      const doneB = await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      need(doneA.state === "delivered" && doneB.state === "delivered", `${mode}: both quests must deliver.`)
      const shared = c.mainFile(p, "shared.txt")
      need(shared.includes("from-A") && shared.includes("from-B"), `${mode}: both sides must be on main, got: ${shared}`)
      need(c.mainFile(p, "a1.txt") === "a1\n" && c.mainFile(p, "a2.txt") === "a2\n", `${mode}: A files must be on main.`)
      need(c.mainFile(p, "b1.txt") === "b1\n" && c.mainFile(p, "b2.txt") === "b2\n", `${mode}: B files must be on main.`)
      return tally(c.turns.slice(startTurns))
    }

    const clean = await runPair("clean")
    const conflict = await runPair("conflict")
    const total = {
      leader: clean.by.leader + conflict.by.leader,
      builder: clean.by.builder + conflict.by.builder,
      check: clean.by.check + conflict.by.check,
      repair: clean.by.repair + conflict.by.repair,
      judge: clean.by.judge + conflict.by.judge,
      sum: clean.sum + conflict.sum,
      chars: clean.chars + conflict.chars,
    }
    console.log(`MEASURE clean:    turns=${JSON.stringify(clean.by)} sum=${clean.sum} prompt_chars=${clean.chars}`)
    console.log(`MEASURE conflict: turns=${JSON.stringify(conflict.by)} sum=${conflict.sum} prompt_chars=${conflict.chars}`)
    console.log(`MEASURE total:    turns=${JSON.stringify({ leader: total.leader, builder: total.builder, check: total.check, repair: total.repair, judge: total.judge })} sum=${total.sum} prompt_chars=${total.chars}`)
  })

  await scenario("clean early merge needs no repair turn and the running builder gets no message", async c => {
    const p = c.project({ push: "alone" }, { "shared.txt": "top\n2\n3\n4\n5\nbottom\n" })
    let releaseA!: () => void, releaseB1!: () => void
    const b1Running = new Promise<void>(r => { releaseA = r })
    const b1CanFinish = new Promise<void>(r => { releaseB1 = r })
    let b1Turns = 0, b2SawFromA = false

    c.agent(byRole({
      leader: t => {
        const isA = t.message.includes("Clean early A")
        return json({
          summary: isA ? "A updates top of shared.txt." : "B updates b1.txt then bottom of shared.txt.",
          hard: 1,
          tasks: isA
            ? [{ n: 1, title: "A top edit", brief: "Change top in shared.txt", role: "builder", done_means: "shared.txt starts with from-A", files: ["shared.txt", "a1.txt", "a2.txt", "a3.txt"], after: [] }]
            : [
                { n: 1, title: "B first task", brief: "Write b1.txt", role: "builder", done_means: "b1.txt exists", files: ["b1.txt", "b2.txt", "b3.txt"], after: [] },
                { n: 2, title: "B second task", brief: "Change bottom in shared.txt", role: "builder", done_means: "shared.txt ends with from-B", files: ["shared.txt"], after: [1] },
              ],
          tests: ["Both sides in shared.txt"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("A top edit")) {
          await b1Running
          const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
          t.write("shared.txt", cur.replace("top\n", "from-A\n"))
          t.ship("A top edit")
          return json({ done: true, summary: "Updated top of shared.txt", checks: [{ what: "head -1 shared.txt", passed: true, saw: "from-A" }] })
        }
        if (t.title.includes("B first task")) {
          b1Turns++
          releaseA()
          await b1CanFinish
          t.write("b1.txt", "b1\n")
          t.ship("Add b1.txt")
          return json({ done: true, summary: "Created b1.txt", checks: [{ what: "cat b1.txt", passed: true, saw: "b1" }] })
        }
        const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
        b2SawFromA = cur.includes("from-A\n")
        t.write("shared.txt", cur.replace("bottom\n", "from-B\n"))
        t.ship("B bottom edit")
        return json({ done: true, summary: "Updated bottom of shared.txt", checks: [{ what: "tail -1 shared.txt", passed: true, saw: "from-B" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["shared.txt verified"], problems: [] }),
    }))

    const qA = c.post(p, { title: "Clean early A", goal: "Clean early A edits top of shared.txt" })
    const qB = c.post(p, { title: "Clean early B", goal: "Clean early B adds b1.txt and edits bottom of shared.txt" })
    await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    // Wait until early merge brought A's commit into qB's branch while B1 is still running.
    await c.waitUntil("qB branch merged origin/main cleanly", () => {
      try { return gitCmd(["--git-dir", p.url, "show", `ichor/q${qB.n}:shared.txt`]).includes("from-A") } catch { return false }
    })
    releaseB1()
    const doneB = await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(doneB.state === "delivered", "Quest B must deliver.")
    need(b1Turns === 1, `Running builder must get no extra message/turn, saw ${b1Turns}.`)
    need(c.turns.filter(t => t.title.includes("[REPAIR]")).length === 0, "Clean early merge must need no repair turn.")
    need(b2SawFromA, "Task 2 must start from quest branch already containing A's commit.")
    const shared = c.mainFile(p, "shared.txt")
    need(shared.includes("from-A\n") && shared.includes("from-B\n"), `Both sides must be on main, got: ${shared}`)
  })

  await scenario("conflict makes the merge task before the second task starts", async c => {
    const p = c.project({ push: "alone" }, { "shared.txt": "base\n" })
    const order: string[] = []
    let b2SawBoth = false
    let pushedOther = false
    const pushConflictToMain = () => {
      if (pushedOther) return
      pushedOther = true
      const dir = `${root}/repos/early-conflict-${Date.now()}`
      gitCmd(["clone", "-q", p.url, dir])
      writeFileSync(join(dir, "shared.txt"), "from-other\n")
      gitCmd(["commit", "-qam", "Other quest edits shared.txt"], dir)
      gitCmd(["push", "-q", "origin", "main"], dir)
      rmSync(dir, { recursive: true, force: true })
    }

    c.agent(byRole({
      leader: json({
        summary: "Edit shared.txt then write b2.txt.",
        hard: 1,
        tasks: [
          { n: 1, title: "Task one", brief: "Write from-B1 to shared.txt", role: "builder", done_means: "shared.txt says from-B1", files: ["shared.txt"], after: [] },
          { n: 2, title: "Task two", brief: "Write b2.txt", role: "builder", done_means: "b2.txt exists", files: ["b2.txt"], after: [1] },
        ],
        tests: ["shared.txt has both sides and b2.txt exists"],
        ask: false,
      }),
      builder: t => {
        if (t.title.includes("Task one")) {
          order.push("T1")
          t.write("shared.txt", "from-B1\n")
          t.ship("B1 edits shared.txt")
          return json({ done: true, summary: "Wrote from-B1", checks: [{ what: "cat shared.txt", passed: true, saw: "from-B1" }] })
        }
        order.push("T2")
        const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
        b2SawBoth = cur.includes("from-other") && cur.includes("from-B1")
        t.write("b2.txt", "b2\n")
        t.ship("Add b2.txt")
        return json({ done: true, summary: "Created b2.txt", checks: [{ what: "cat b2.txt", passed: true, saw: "b2" }] })
      },
      check: t => {
        if (t.title.includes("Task one")) pushConflictToMain()
        return passCheck
      },
      repair: t => {
        order.push("MERGE")
        t.git("fetch", "-q", "origin")
        try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
        t.write("shared.txt", "from-other\nfrom-B1\n")
        t.ship("Solve conflict in shared.txt keeping both sides")
        return json({ done: true, summary: "Merged origin/main", checks: [{ what: "cat shared.txt", passed: true, saw: "from-other from-B1" }] })
      },
      judge: json({ passed: true, evidence: ["shared.txt has both sides and b2.txt exists"], problems: [] }),
    }))

    const q = c.post(p, { title: "Early conflict quest", goal: "shared.txt keeps both sides and b2.txt exists" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(order.join(",") === "T1,MERGE,T2", `Expected merge task before Task 2 (T1,MERGE,T2), saw ${order.join(",")}.`)
    need(b2SawBoth, "Task 2 must start with both sides merged in shared.txt.")
    const tasks = c.tasks(q.id)
    const mergeTask = tasks.find(t => t.role === "repair")
    const t2 = tasks.find(t => t.n === 2)
    need(mergeTask && mergeTask.after.length === 0 && mergeTask.files?.includes("shared.txt"), `Merge task must have after:[] and conflicting files, got ${JSON.stringify(mergeTask)}.`)
    need(t2 && t2.after.includes(mergeTask.n), `Task 2 must wait on merge task #${mergeTask.n}, got after=${JSON.stringify(t2?.after)}.`)
    need(done.merges === 1 && done.round === 1, `Expected 1 merge in round 1, saw merges=${done.merges} round=${done.round}.`)
    need(c.mainFile(p, "shared.txt") === "from-other\nfrom-B1\n" && c.mainFile(p, "b2.txt") === "b2\n", "Merged shared.txt and b2.txt must be on main.")
  })

  await scenario("quest delivered while Judge runs merges before repair", async c => {
    // Part 1: clean merge — A delivers while B's Judge stays running; Judge fails B; repair begins with A's change and no merge task.
    const p1 = c.project({ push: "alone" }, { "shared.txt": "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n" })
    let judgeB1 = 0, repairSawA1 = false
    c.agent(byRole({
      leader: t => {
        const isA = t.message.includes("Clean A during Judge")
        return json({
          summary: isA ? "A updates l8 of shared.txt and adds a.txt." : "B updates l1 of shared.txt and adds b.txt.",
          hard: 1,
          tasks: [{
            n: 1,
            title: isA ? "Write A" : "Write B",
            brief: isA ? "Update l8 and add a.txt" : "Update l1 and add b.txt",
            role: "builder",
            done_means: isA ? "a.txt exists" : "b.txt exists",
            files: isA ? ["a.txt", "a2.txt", "a3.txt"] : ["shared.txt", "b.txt"],
            after: [],
          }],
          tests: [isA ? "a.txt exists" : "b.txt has v2"],
          ask: false,
        })
      },
      builder: t => {
        const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
        if (t.title.includes("Write A")) {
          t.write("shared.txt", cur.replace("l8\n", "from-A\n"))
          t.write("a.txt", "from-A\n")
          t.ship("A change")
          return json({ done: true, summary: "Added A", checks: [{ what: "cat a.txt", passed: true, saw: "from-A" }] })
        }
        t.write("shared.txt", cur.replace("l1\n", "from-B\n"))
        t.write("b.txt", "v1\n")
        t.ship("B change")
        return json({ done: true, summary: "Added B", checks: [{ what: "cat b.txt", passed: true, saw: "v1" }] })
      },
      check: passCheck,
      repair: t => {
        const shared = readFileSync(join(t.worktree, "shared.txt"), "utf8")
        repairSawA1 = existsSync(join(t.worktree, "a.txt")) && shared.includes("from-A\n") && shared.includes("from-B\n")
        t.write("b.txt", "v2\n")
        t.ship("Fix b.txt")
        return json({ done: true, summary: "Fixed b.txt", checks: [{ what: "cat b.txt", passed: true, saw: "v2" }] })
      },
      judge: t => {
        if (t.title.includes("Clean A during Judge")) return json({ passed: true, evidence: ["a.txt present"], problems: [] })
        judgeB1++
        if (judgeB1 === 1) return { text: "", status: "running" }
        return json({ passed: true, evidence: ["b.txt has v2 and shared.txt has both"], problems: [] })
      },
    }))

    const qB1 = c.post(p1, { title: "Clean B during Judge", goal: "b.txt has v2" })
    const judgingB1 = await c.waitFor(qB1.id, x => x.state === "judging" && !!x.judge && !x.judge.ended, 45_000)
    const qA1 = c.post(p1, { title: "Clean A during Judge", goal: "a.txt exists" })
    await c.waitFor(qA1.id, x => x.state === "delivered", 45_000)
    need(!!(c.store.get("quest", qB1.id) as Kept | undefined)?.moved, "qB1.moved must be set while Judge runs after qA1 delivers.")
    finishFakeThread(judgingB1.judge!.thread, json({ passed: false, evidence: ["b.txt is v1"], problems: ["b.txt must say v2"] }))
    const doneB1 = await c.waitFor(qB1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(repairSawA1, "Clean merge: repair must begin with A's change already merged.")
    need(c.tasks(qB1.id).filter(t => t.role === "repair").length === 1 && !doneB1.merges,
      `Clean merge must not create a merge task, got tasks=${JSON.stringify(c.tasks(qB1.id).map(t => t.title))} merges=${doneB1.merges}.`)
    const mainShared1 = c.mainFile(p1, "shared.txt")
    need(mainShared1.includes("from-A\n") && mainShared1.includes("from-B\n") && c.mainFile(p1, "a.txt") === "from-A\n" && c.mainFile(p1, "b.txt") === "v2\n",
      "Clean merge: main must have both A and B.")

    // Part 2: conflict — A edits the same line while B's Judge runs; merge task must run BEFORE the repair task.
    const p2 = c.project({ push: "alone" }, { "shared.txt": "base\n" })
    let judgeB2 = 0, repairSawA2 = false, mergePrompt2 = ""
    const order2: string[] = []
    c.agent(byRole({
      leader: t => {
        const isA = t.message.includes("Conflict A during Judge")
        return json({
          summary: isA ? "A writes from-A to shared.txt." : "B writes from-B to shared.txt and b.txt.",
          hard: 1,
          tasks: [{
            n: 1,
            title: isA ? "Write A2" : "Write B2",
            brief: isA ? "Write from-A to shared.txt" : "Write from-B to shared.txt and b.txt",
            role: "builder",
            done_means: isA ? "shared.txt has from-A" : "shared.txt has from-B and b.txt exists",
            files: isA ? ["a1.txt", "a2.txt", "a3.txt"] : ["shared.txt", "b.txt"],
            after: [],
          }],
          tests: [isA ? "shared.txt has from-A" : "shared.txt has both sides and b.txt has v2"],
          ask: false,
        })
      },
      builder: t => {
        if (t.title.includes("Write A2")) {
          t.write("shared.txt", "from-A\n")
          t.ship("A2 edits shared.txt")
          return json({ done: true, summary: "Wrote from-A", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A" }] })
        }
        t.write("shared.txt", "from-B\n")
        t.write("b.txt", "v1\n")
        t.ship("B2 edits shared.txt")
        return json({ done: true, summary: "Wrote from-B", checks: [{ what: "cat shared.txt", passed: true, saw: "from-B" }] })
      },
      check: passCheck,
      repair: t => {
        if (t.title.includes("Bring it together")) {
          order2.push("MERGE")
          mergePrompt2 = t.message
          t.git("fetch", "-q", "origin")
          try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
          t.write("shared.txt", "from-A\nfrom-B\n")
          t.ship("Merge origin/main keeping both sides")
          return json({ done: true, summary: "Merged both sides", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A from-B" }] })
        }
        order2.push("REPAIR")
        const shared = readFileSync(join(t.worktree, "shared.txt"), "utf8")
        repairSawA2 = shared.includes("from-A\n") && shared.includes("from-B\n")
        t.write("b.txt", "v2\n")
        t.ship("Fix b.txt after merge")
        return json({ done: true, summary: "Fixed b.txt", checks: [{ what: "cat b.txt", passed: true, saw: "v2" }] })
      },
      judge: t => {
        if (t.title.includes("Conflict A during Judge")) return json({ passed: true, evidence: ["shared.txt has from-A"], problems: [] })
        judgeB2++
        if (judgeB2 === 1) return { text: "", status: "running" }
        return json({ passed: true, evidence: ["shared.txt has both sides and b.txt has v2"], problems: [] })
      },
    }))

    const qB2 = c.post(p2, { title: "Conflict B during Judge", goal: "b.txt has v2 and shared.txt keeps both sides" })
    const judgingB2 = await c.waitFor(qB2.id, x => x.state === "judging" && !!x.judge && !x.judge.ended, 45_000)
    const qA2 = c.post(p2, { title: "Conflict A during Judge", goal: "shared.txt has from-A" })
    await c.waitFor(qA2.id, x => x.state === "delivered", 45_000)
    need(!!(c.store.get("quest", qB2.id) as Kept | undefined)?.moved, "qB2.moved must be set while Judge runs after qA2 delivers.")
    finishFakeThread(judgingB2.judge!.thread, json({ passed: false, evidence: ["b.txt is v1"], problems: ["b.txt must say v2"] }))
    const doneB2 = await c.waitFor(qB2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(order2.join(",") === "MERGE,REPAIR", `Conflict: expected merge task before repair (MERGE,REPAIR), saw ${order2.join(",")}.`)
    need(repairSawA2, "Conflict: repair must begin with A's change merged in.")
    need(!mergePrompt2.includes("Repaired earlier, must not come back:") && !mergePrompt2.includes("b.txt must say v2"),
      `Merge task running before waiting repair must not list waiting finding as repaired earlier:\n${mergePrompt2}`)
    const tasksB2 = c.tasks(qB2.id)
    const mergeB2 = tasksB2.find(t => t.title.includes("Bring it together"))
    const repairB2 = tasksB2.find(t => t.title.includes("Repair what the judge found"))
    need(mergeB2 && repairB2 && repairB2.after.includes(mergeB2.n),
      `Repair task must wait on merge task #${mergeB2?.n}, got after=${JSON.stringify(repairB2?.after)}.`)
    need(doneB2.merges === 1 && c.mainFile(p2, "shared.txt") === "from-A\nfrom-B\n" && c.mainFile(p2, "b.txt") === "v2\n",
      "Conflict: main must have merged shared.txt and repaired b.txt.")

    // Part 3: round 3 Judge failure goes stuck without losing `moved`, so Try again merges early before re-judging.
    const p3 = c.project({ push: "alone" }, { "shared.txt": "base\n" })
    let judgeB3 = 0, repairCount3 = 0, mergedAfterAgain = false, mergePrompt3 = ""
    c.agent(byRole({
      leader: t => {
        const isA = t.message.includes("Stuck A during Judge")
        return json({
          summary: isA ? "A edits shared.txt." : "B edits shared.txt.",
          hard: 1,
          tasks: [{
            n: 1,
            title: isA ? "Write A3" : "Write B3",
            brief: "Edit shared.txt",
            role: "builder",
            done_means: "shared.txt edited",
            files: isA ? ["a1.txt", "a2.txt", "a3.txt"] : ["shared.txt", "b.txt"],
            after: [],
          }],
          tests: ["shared.txt updated"],
          ask: false,
        })
      },
      builder: t => {
        if (t.title.includes("Write A3")) {
          t.write("shared.txt", "from-A\n")
          t.ship("A3 edits shared.txt")
          return json({ done: true, summary: "Wrote from-A", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A" }] })
        }
        t.write("shared.txt", "from-B\n")
        t.write("b.txt", "v1\n")
        t.ship("B3 edits shared.txt")
        return json({ done: true, summary: "Wrote from-B", checks: [{ what: "cat shared.txt", passed: true, saw: "from-B" }] })
      },
      check: passCheck,
      repair: t => {
        if (t.title.includes("Bring it together")) {
          mergedAfterAgain = true
          mergePrompt3 = t.message
          t.git("fetch", "-q", "origin")
          try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
          t.write("shared.txt", "from-A\nfrom-B\n")
          t.ship("Merge origin/main after Try again")
          return json({ done: true, summary: "Merged after Try again", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A from-B" }] })
        }
        repairCount3++
        t.write("b.txt", `v${repairCount3 + 1}\n`)
        t.ship(`Repair attempt ${repairCount3}`)
        return json({ done: true, summary: `Updated b.txt v${repairCount3 + 1}`, checks: [{ what: "cat b.txt", passed: true, saw: `v${repairCount3 + 1}` }] })
      },
      judge: t => {
        if (t.title.includes("Stuck A during Judge")) return json({ passed: true, evidence: ["shared.txt has from-A"], problems: [] })
        judgeB3++
        if (judgeB3 <= 2) return json({ passed: false, evidence: ["still failing"], problems: [`round ${judgeB3} issue`] })
        if (judgeB3 === 3) return { text: "", status: "running" }
        return json({ passed: true, evidence: ["merged and ready"], problems: [] })
      },
    }))

    const qB3 = c.post(p3, { title: "Stuck B during Judge", goal: "shared.txt keeps both sides" })
    const judgingB3 = await c.waitFor(qB3.id, x => x.state === "judging" && x.round === 3 && !!x.judge && !x.judge.ended, 45_000)
    const qA3 = c.post(p3, { title: "Stuck A during Judge", goal: "shared.txt has from-A" })
    await c.waitFor(qA3.id, x => x.state === "delivered", 45_000)
    finishFakeThread(judgingB3.judge!.thread, json({ passed: false, evidence: ["round 3 fail"], problems: ["round 3 issue"] }))
    const stuckB3 = await c.waitFor(qB3.id, x => x.state === "stuck", 45_000)
    need(!!(stuckB3 as Kept).moved, "stuck() on round limit must keep quest.moved for Try again.")
    c.act(stuckB3, "again")
    const doneB3 = await c.waitFor(qB3.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(mergedAfterAgain, "Try again must run earlyMerge before re-judging when moved was preserved.")
    need(mergePrompt3.includes("Repaired earlier, must not come back:")
      && mergePrompt3.includes("- round 1 issue")
      && mergePrompt3.includes("- round 2 issue")
      && !mergePrompt3.includes("round 3 issue"),
      `Merge task after Try again must list only round 1 and 2 issues as repaired earlier, not waiting round 3 issue:\n${mergePrompt3}`)
    need(doneB3.state === "delivered" && c.mainFile(p3, "shared.txt") === "from-A\nfrom-B\n", "Stuck quest must deliver merged shared.txt after Try again.")
  })

  await scenario("builder conflict goes back into the same thread", async c => {
    const p = c.project({ push: "alone" }, { "shared.txt": "base\n" })
    let releaseA!: () => void, releaseB!: () => void
    const bStarted = new Promise<void>(r => { releaseA = r })
    const bCanShip = new Promise<void>(r => { releaseB = r })
    let firstThread = "", secondThread = "", secondPrompt = "", bChecks = 0

    c.agent(byRole({
      leader: t => {
        const isA = t.message.includes("Builder conflict A")
        return json({
          summary: isA ? "A updates shared.txt." : "B updates shared.txt.",
          hard: 1,
          tasks: [{ n: 1, title: isA ? "A edit" : "B edit", brief: "Update shared.txt", role: "builder", done_means: "shared.txt updated", files: isA ? ["shared.txt", "a1.txt", "a2.txt", "a3.txt"] : ["shared.txt", "b1.txt", "b2.txt", "b3.txt"], after: [] }],
          tests: ["shared.txt has both sides"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("A edit")) {
          await bStarted
          t.write("shared.txt", "from-A\n")
          t.ship("A edit shared.txt")
          return json({ done: true, summary: "Wrote from-A", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A" }] })
        }
        if (t.turn === 1) {
          firstThread = t.thread
          releaseA()
          await bCanShip
          t.write("shared.txt", "from-B\n")
          t.ship("B edit shared.txt")
          return json({ done: true, summary: "Wrote from-B", checks: [{ what: "cat shared.txt", passed: true, saw: "from-B" }] })
        }
        secondThread = t.thread
        secondPrompt = t.message
        t.git("fetch", "-q", "origin")
        try { t.git("merge", "-q", "--no-edit", `origin/ichor/q${qB.n}`) } catch {}
        t.write("shared.txt", "from-A\nfrom-B\n")
        t.ship("Merge quest branch keeping both sides")
        return json({ done: true, summary: "Merged both sides", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A from-B" }] })
      },
      check: t => {
        if (t.title.includes("B edit")) bChecks++
        return passCheck
      },
      judge: json({ passed: true, evidence: ["shared.txt has both sides"], problems: [] }),
    }))

    const qA = c.post(p, { title: "Builder conflict A", goal: "Builder conflict A writes from-A" })
    const qB = c.post(p, { title: "Builder conflict B", goal: "Builder conflict B writes from-B" })
    await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    await c.waitUntil("qB branch merged origin/main", () => {
      try { return gitCmd(["--git-dir", p.url, "show", `ichor/q${qB.n}:shared.txt`]).includes("from-A") } catch { return false }
    })
    releaseB()
    const doneB = await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(doneB.state === "delivered", "Quest B must deliver.")
    need(firstThread && secondThread === firstThread, `Expected conflict retry in same thread (${firstThread}), got ${secondThread}.`)
    need(secondPrompt.includes(`origin/ichor/q${qB.n}`) && secondPrompt.includes("shared.txt") && secondPrompt.includes("keep both sides"), `Expected merge instructions in same-thread prompt, got:\n${secondPrompt}`)
    need(bChecks === 0, `Single-builder quest needs no helper check (expected 0 checks, saw ${bChecks}).`)
    const [bTask] = c.tasks(qB.id)
    need(bTask && bTask.tries === 1 && !bTask.tried?.length, `Builder merge conflict must not count as a failed try, got tries=${bTask?.tries} tried=${JSON.stringify(bTask?.tried)}.`)
    need(c.mainFile(p, "shared.txt") === "from-A\nfrom-B\n", `Both sides must be on main, got: ${c.mainFile(p, "shared.txt")}`)
  })

  await scenario("after a passed Judge a clean merge gets one short check and no second Judge", async c => {
    const p = c.project({ push: "ask" }, { "shared.txt": "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n", "other.txt": "0\n" })
    let judgeRuns = 0, shortChecks = 0, shortTitle = "", shortModel = "", shortPrompt = "", checkedHead = ""

    const pushCleanToMain = () => {
      const dir = `${root}/repos/clean-main-${Date.now()}`
      gitCmd(["clone", "-q", p.url, dir])
      const cur = readFileSync(join(dir, "shared.txt"), "utf8")
      writeFileSync(join(dir, "shared.txt"), cur.replace("l8\n", "from-main\n"))
      writeFileSync(join(dir, "other.txt"), "1\n")
      gitCmd(["add", "-A"], dir)
      gitCmd(["commit", "-q", "-m", "Other quest clean main edit"], dir)
      gitCmd(["push", "-q", "origin", "main"], dir)
      rmSync(dir, { recursive: true, force: true })
    }

    c.agent(byRole({
      leader: json({
        summary: "Edit top of shared.txt and add q1.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write q1", brief: "Update shared.txt top and create q1.txt", role: "builder", done_means: "shared.txt has from-Q1 and q1.txt exists", files: ["shared.txt", "q1.txt"], after: [] }],
        tests: ["shared.txt and q1.txt exist"],
        ask: false,
      }),
      builder: t => {
        const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
        t.write("shared.txt", cur.replace("l1\n", "from-Q1\n"))
        t.write("q1.txt", "q1\n")
        t.ship("Q1 edits shared.txt and q1.txt")
        return json({ done: true, summary: "Updated shared.txt and added q1.txt", checks: [{ what: "cat q1.txt", passed: true, saw: "q1" }] })
      },
      check: t => {
        if (!t.title.includes("[T")) {
          const cur = c.store.get("quest", q.id)
          need(cur?.state === "judging" && !!cur.short, `Expected q.short to be set while judging during short check, got state=${cur?.state} short=${JSON.stringify(cur?.short)}.`)
          shortChecks++
          shortTitle = t.title
          shortModel = t.model
          shortPrompt = t.message
          checkedHead = t.git("rev-parse", "HEAD").trim()
        }
        return passCheck
      },
      judge: () => {
        judgeRuns++
        return json({ passed: true, evidence: ["q1.txt and shared.txt verified"], problems: [] })
      },
    }))

    const q = c.post(p, { title: "Short check pass", goal: "shared.txt has from-Q1 and q1.txt exists" })
    const waitPush = await c.waitFor(q.id, x => x.state === "push?", 45_000)
    pushCleanToMain()
    c.act(waitPush, "push")
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(judgeRuns === 1, `Expected 1 Judge and no second Judge, saw ${judgeRuns}.`)
    need(shortChecks === 1, `Expected 1 short check, saw ${shortChecks}.`)
    need(shortTitle.startsWith(`[Q${q.n}][CHECK]`), `Expected [Q${q.n}][CHECK] title, got ${shortTitle}.`)
    need(shortModel === defaultModels.helper, `Expected helper model for short check, got ${shortModel}.`)
    need(shortPrompt.includes("shared.txt") && shortPrompt.includes("q1.txt") && shortPrompt.includes("other.txt"), `Short check prompt must list shared, quest and main files:\n${shortPrompt}`)
    need(shortPrompt.indexOf("shared.txt") < shortPrompt.indexOf("q1.txt") && shortPrompt.indexOf("shared.txt") < shortPrompt.indexOf("other.txt"), "Short check prompt must list shared files first.")
    need(done.commit === checkedHead && done.commit === c.mainCommit(p), `Main must receive the exact short-checked commit ${checkedHead}, got ${done.commit} / ${c.mainCommit(p)}.`)
    const shared = c.mainFile(p, "shared.txt")
    need(shared.includes("from-Q1\n") && shared.includes("from-main\n") && c.mainFile(p, "q1.txt") === "q1\n" && c.mainFile(p, "other.txt") === "1\n", "Both sides must be on main.")

    // Two unusable short check answers fall back to a full Judge.
    const p2 = c.project({ push: "alone" }, { "a.txt": "0\n" })
    let j2 = 0, sc2 = 0
    c.agent(byRole({
      leader: json({ summary: "Add f.txt.", hard: 1, tasks: [{ n: 1, title: "Add f", brief: "Write f.txt", role: "builder", done_means: "f.txt exists", files: ["f.txt"], after: [] }], tests: ["f.txt exists"], ask: false }),
      builder: t => { t.write("f.txt", "ok\n"); t.ship("Add f.txt"); return json({ done: true, summary: "Added f.txt", checks: [{ what: "cat f.txt", passed: true, saw: "ok" }] }) },
      check: t => {
        if (!t.title.includes("[T")) { sc2++; return "No JSON block in this short check answer." }
        return passCheck
      },
      judge: () => {
        j2++
        if (j2 === 1) {
          const dir = `${root}/repos/unusable-main-${Date.now()}`
          gitCmd(["clone", "-q", p2.url, dir])
          writeFileSync(join(dir, "m.txt"), "m\n")
          gitCmd(["add", "m.txt"], dir)
          gitCmd(["commit", "-q", "-m", "Main moved"], dir)
          gitCmd(["push", "-q", "origin", "main"], dir)
          rmSync(dir, { recursive: true, force: true })
        }
        return json({ passed: true, evidence: ["f.txt verified"], problems: [] })
      },
    }))
    const q2 = c.post(p2, { title: "Short check fallback", goal: "f.txt exists" })
    await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(sc2 === 2 && j2 === 2, `Expected 2 unusable short checks then a 2nd full Judge, saw sc=${sc2} judge=${j2}.`)
  })

  await scenario("a failing short check never reaches main", async c => {
    const p = c.project({ push: "alone" }, { "shared.txt": "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n" })
    let judgeRuns = 0, shortRuns = 0, failedCommit = "", mainBeforeShort = "", repairRan = false

    c.agent(byRole({
      leader: json({
        summary: "Edit l1 of shared.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Edit l1", brief: "Replace l1 with from-Q1", role: "builder", done_means: "shared.txt has from-Q1", files: ["shared.txt"], after: [] }],
        tests: ["shared.txt has from-Q1 and works with main"],
        ask: false,
      }),
      builder: t => {
        const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
        t.write("shared.txt", cur.replace("l1\n", "from-Q1\n"))
        t.ship("Edit l1")
        return json({ done: true, summary: "Edited l1", checks: [{ what: "cat shared.txt", passed: true, saw: "from-Q1" }] })
      },
      check: t => {
        if (!t.title.includes("[T")) {
          shortRuns++
          failedCommit = t.git("rev-parse", "HEAD").trim()
          return json({ passed: false, checks: [{ what: "bun test", passed: false, saw: "mismatch" }], problems: ["from-Q1 breaks with from-main"] })
        }
        return passCheck
      },
      repair: t => {
        repairRan = true
        need(c.mainCommit(p) === mainBeforeShort && !c.mainFile(p, "shared.txt").includes("from-Q1"),
          `Failing short check must never push to main (main=${c.mainCommit(p)}, expected=${mainBeforeShort}).`)
        need(t.message.includes("from-Q1 breaks with from-main"), `Repair must see short check problem:\n${t.message}`)
        const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
        t.write("shared.txt", cur.replace("from-Q1\n", "from-Q1-fixed\n"))
        t.ship("Fix short check break")
        return json({ done: true, summary: "Fixed compatibility with from-main", checks: [{ what: "cat shared.txt", passed: true, saw: "from-Q1-fixed" }] })
      },
      judge: () => {
        judgeRuns++
        if (judgeRuns === 1) {
          const dir = `${root}/repos/fail-short-main-${Date.now()}`
          gitCmd(["clone", "-q", p.url, dir])
          const cur = readFileSync(join(dir, "shared.txt"), "utf8")
          writeFileSync(join(dir, "shared.txt"), cur.replace("l8\n", "from-main\n"))
          gitCmd(["commit", "-qam", "Main changed l8"], dir)
          gitCmd(["push", "-q", "origin", "main"], dir)
          mainBeforeShort = gitCmd(["rev-parse", "HEAD"], dir).trim()
          rmSync(dir, { recursive: true, force: true })
        }
        return json({ passed: true, evidence: ["shared.txt verified"], problems: [] })
      },
    }))

    const q = c.post(p, { title: "Failing short check", goal: "shared.txt works with main" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(shortRuns === 1 && repairRan && judgeRuns === 2, `Expected 1 short check, repair, and 2nd full Judge, saw short=${shortRuns} repair=${repairRan} judge=${judgeRuns}.`)
    need(done.round === 1, `Short check failure must not consume a Judge round, saw round=${done.round}.`)
    need(failedCommit && failedCommit !== done.commit && c.mainCommit(p) === done.commit, "Failing short check commit must differ from delivered commit on main.")
    const mainText = c.mainFile(p, "shared.txt")
    need(mainText.includes("from-Q1-fixed\n") && mainText.includes("from-main\n") && !mainText.includes("from-Q1\n"), `Main must have fixed content, got: ${mainText}`)
  })

  await scenario("the repair prompt lacks the goal and has problem, files and branch", async c => {
    const GOAL = "SECRET_GOAL_TEXT_MUST_NOT_APPEAR_IN_REPAIR"
    const OLD_WORD = "OLD_USER_WORD_MUST_NOT_APPEAR_IN_REPAIR"
    const T1_SUM = "TASK_ONE_SUMMARY_MUST_NOT_APPEAR_IN_REPAIR"
    const PROBLEM = "UNIQUE_JUDGE_PROBLEM_IN_APP_TS"
    const p = c.project({ push: "alone" }, { "app.txt": "v0\n" })
    let repairPrompt = "", repairBranch = "", repairCheckPrompt = ""

    c.agent(byRole({
      leader: json({
        summary: "Update app.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Update app", brief: "Write v1 to app.txt", role: "builder", done_means: "app.txt has v1", files: ["app.txt"], after: [] }],
        tests: ["app.txt has v2"],
        ask: false,
      }),
      builder: t => {
        t.write("app.txt", "v1\n")
        t.ship("Write v1")
        return json({ done: true, summary: T1_SUM, checks: [{ what: "cat app.txt", passed: true, saw: "v1" }] })
      },
      check: t => {
        if (t.title.includes("[T2][CHECK]")) repairCheckPrompt = t.message
        return passCheck
      },
      judge: [
        json({ passed: false, evidence: ["app.txt has v1"], problems: [PROBLEM] }),
        json({ passed: true, evidence: ["app.txt has v2"], problems: [] }),
      ],
      repair: t => {
        repairPrompt = t.message
        repairBranch = t.branch
        t.write("app.txt", "v2\n")
        t.ship("Fix app.txt")
        return json({ done: true, summary: "Fixed app.txt", checks: [{ what: "cat app.txt", passed: true, saw: "v2" }] })
      },
    }))

    const q = c.post(p, { title: "Brief repair quest", goal: GOAL, words: [OLD_WORD] })
    await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    const repairTask = c.tasks(q.id).find(t => t.role === "repair")
    need(repairTask && repairTask.after.length === 0 && repairTask.files?.includes("app.txt"), `Repair task must have after:[] and changed files, got ${JSON.stringify(repairTask)}.`)
    need(!repairPrompt.includes(GOAL), `Repair prompt must lack the goal:\n${repairPrompt}`)
    need(!repairPrompt.includes(OLD_WORD), `Repair prompt must lack old words:\n${repairPrompt}`)
    need(!repairPrompt.includes(T1_SUM), `Repair prompt must lack summaries of earlier tasks:\n${repairPrompt}`)
    need(repairPrompt.includes(`quest ${q.n}`) && repairPrompt.includes("Brief repair quest"), `Repair prompt must hold quest number and title:\n${repairPrompt}`)
    need(repairPrompt.includes(PROBLEM) && repairPrompt.includes("app.txt") && repairPrompt.includes(repairBranch) && repairPrompt.includes(`origin/ichor/q${q.n}`),
      `Repair prompt must hold problem, files, own branch and quest branch:\n${repairPrompt}`)
    need(!repairCheckPrompt, `Repair after Judge must not run a helper check, saw:\n${repairCheckPrompt}`)

    // Also verify a merge repair prompt includes one line each for both quests and lacks the goal.
    const p2 = c.project({ push: "alone" }, { "m.txt": "base\n" })
    const GOAL2 = "MERGE_GOAL_SECRET_TEXT"
    let mergePrompt = "", pushedOther = false
    c.agent(byRole({
      leader: json({
        summary: "Write our change to m.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write m", brief: "Write ours to m.txt", role: "builder", done_means: "m.txt has ours", files: ["m.txt"], after: [] }],
        tests: ["m.txt has both sides"],
        ask: false,
      }),
      builder: t => {
        t.write("m.txt", "ours\n")
        t.ship("Write ours")
        if (!pushedOther) {
          pushedOther = true
          const dir = `${root}/repos/merge-prompt-${Date.now()}`
          gitCmd(["clone", "-q", p2.url, dir])
          writeFileSync(join(dir, "m.txt"), "theirs\n")
          gitCmd(["commit", "-qam", "Other feature edits m.txt"], dir)
          gitCmd(["push", "-q", "origin", "main"], dir)
          rmSync(dir, { recursive: true, force: true })
        }
        return json({ done: true, summary: "Wrote ours", checks: [{ what: "cat m.txt", passed: true, saw: "ours" }] })
      },
      check: passCheck,
      repair: t => {
        mergePrompt = t.message
        t.git("fetch", "-q", "origin")
        try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
        t.write("m.txt", "theirs\nours\n")
        t.ship("Merge m.txt keeping both")
        return json({ done: true, summary: "Merged m.txt", checks: [{ what: "cat m.txt", passed: true, saw: "theirs ours" }] })
      },
      judge: json({ passed: true, evidence: ["m.txt has both sides"], problems: [] }),
    }))
    const q2 = c.post(p2, { title: "Merge brief quest", goal: GOAL2 })
    await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(!mergePrompt.includes(GOAL2), `Merge repair prompt must lack the goal:\n${mergePrompt}`)
    need(mergePrompt.includes("m.txt") && mergePrompt.includes("Other feature edits m.txt") && mergePrompt.includes("Merge brief quest"),
      `Merge repair prompt must include conflicting file and one line each about both sides:\n${mergePrompt}`)
  })

  await scenario("going live delivers on matching or later main commit, ignores non-main commits", async c => {
    quests.liveTiming.pollMs = 20
    quests.liveTiming.waitMs = 30_000
    const p = c.project({ push: "alone", live: "https://app.example.com/health" })
    const initialCommit = c.mainCommit(p)
    let runningCommit = initialCommit
    let probes = 0
    c.probe.running = async () => { probes++; return { commit: runningCommit } }

    c.agent(byRole({
      leader: t => json({
        summary: `Plan for ${t.title}`,
        hard: 1,
        tasks: [{ n: 1, title: "Write live file", brief: "Write live.txt", role: "builder", done_means: "live.txt updated", files: ["live.txt"], after: [] }],
        tests: ["live.txt updated"],
        ask: false,
      }),
      builder: t => {
        t.write("live.txt", `${t.branch}\n`)
        t.ship(`Ship ${t.branch}`)
        return json({ done: true, summary: "Updated live.txt", checks: [{ what: "cat live.txt", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["live.txt verified"], problems: [] }),
    }))

    // 1) Exact / shortened commit match; non-main descendant and unknown commits do NOT deliver.
    const q1 = c.post(p, { title: "Live exact commit", goal: "live.txt updated" })
    const g1 = await c.waitFor(q1.id, x => x.state === "going" && !!x.commit && !!x.pushed && !!x.why)
    need(g1.why === `On main; app.example.com still runs ${initialCommit.slice(0, 9)}.`, `Unexpected going why: ${g1.why}`)

    // Repeated polls with same running commit must not save q1 again.
    let saves = 0
    const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.id === q1.id) saves++ })
    const beforeProbes = probes
    await c.waitUntil("more probes with same commit", () => probes >= beforeProbes + 3)
    off()
    need(saves === 0, `Expected 0 saves when running commit unchanged, saw ${saves}.`)

    // Create a commit descending from q1.commit on a side branch (NOT on origin/main).
    const tmpSide = `${root}/side-${Date.now()}`
    gitCmd(["clone", "-q", p.url, tmpSide])
    gitCmd(["checkout", "-q", "-b", "side-only", g1.commit!], tmpSide)
    writeFileSync(join(tmpSide, "side.txt"), "not on main\n")
    gitCmd(["add", "side.txt"], tmpSide)
    gitCmd(["commit", "-q", "-m", "Side branch commit"], tmpSide)
    gitCmd(["push", "-q", "origin", "HEAD:refs/heads/side-only"], tmpSide)
    const sideCommit = gitCmd(["rev-parse", "HEAD"], tmpSide).trim()
    rmSync(tmpSide, { recursive: true, force: true })

    runningCommit = sideCommit
    const pSide = probes
    await c.waitUntil("probed side commit", () => probes >= pSide + 3)
    need(c.store.get("quest", q1.id)?.state === "going", "A commit not on origin/main must not mark quest delivered.")
    need(c.store.get("quest", q1.id)?.why?.includes(sideCommit.slice(0, 9)), "q.why should update to the side commit.")

    // Unknown commit must not mark delivered.
    runningCommit = "deadbeef0123456"
    const pUnk = probes
    await c.waitUntil("probed unknown commit", () => probes >= pUnk + 2)
    need(c.store.get("quest", q1.id)?.state === "going", "An unknown commit must not mark quest delivered.")

    // Shortened prefix of q1.commit delivers it.
    runningCommit = g1.commit!.slice(0, 9)
    const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
    need(done1.state === "delivered", "Quest 1 must deliver on shortened matching commit.")

    // 2) Later commit on origin/main delivers Quest 2.
    runningCommit = initialCommit
    const q2 = c.post(p, { title: "Live later commit on main", goal: "live.txt updated again" })
    const g2 = await c.waitFor(q2.id, x => x.state === "going" && !!x.commit)
    const tmpLater = `${root}/later-${Date.now()}`
    gitCmd(["clone", "-q", p.url, tmpLater])
    writeFileSync(join(tmpLater, "later.txt"), "newer on main\n")
    gitCmd(["add", "later.txt"], tmpLater)
    gitCmd(["commit", "-q", "-m", "Later commit on main"], tmpLater)
    gitCmd(["push", "-q", "origin", "HEAD:refs/heads/main"], tmpLater)
    const laterCommit = gitCmd(["rev-parse", "HEAD"], tmpLater).trim()
    rmSync(tmpLater, { recursive: true, force: true })

    runningCommit = laterCommit.slice(0, 9)
    const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
    need(done2.state === "delivered", "Quest 2 must deliver when a later commit on origin/main runs.")
  })

  await scenario("going timeout gets stuck, Try again resumes going, plus pause/add/stop/remove-live", async c => {
    quests.liveTiming.pollMs = 20
    quests.liveTiming.waitMs = 250
    const p = c.project({ push: "alone", live: "https://deploy.example.com/health" })
    let answer: { commit: string } | { why: string } = { commit: "abc123def9999" }
    c.probe.running = async () => answer

    c.agent(byRole({
      leader: json({
        summary: "Write status.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write status", brief: "Write status.txt", role: "builder", done_means: "status.txt exists", files: ["status.txt"], after: [] }],
        tests: ["status.txt exists"],
        ask: false,
      }),
      builder: t => {
        t.write("status.txt", `${t.branch}\n`)
        t.ship("Update status.txt")
        return json({ done: true, summary: "Wrote status.txt", checks: [{ what: "cat status.txt", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["status.txt exists"], problems: [] }),
    }))

    const q = c.post(p, { title: "Timeout and try again", goal: "status.txt is live" })
    const g = await c.waitFor(q.id, x => x.state === "going" && !!x.pushed)

    // Pause while going is ignored.
    c.act(g, "pause")
    need(c.store.get("quest", q.id)?.state === "going", "Pause must do nothing while going.")

    // Adding words while going creates a follow-up quest.
    const follow = quests.add(g, "Also add a footer")
    need(follow.id !== q.id && follow.goal.includes(`quest ${q.n}`), "Words added while going must make a follow-up quest.")
    c.act(follow, "stop")

    // After waitMs, quest becomes stuck with exact reason.
    const stuck = await c.waitFor(q.id, x => x.state === "stuck")
    need(stuck.why === "It is on main, but deploy.example.com still runs abc123def after 30 minutes.", `Unexpected stuck why: ${stuck.why}`)
    need(stuck.events?.some(e => e.what === "stuck" && e.cause === "live"), `Expected stuck event with cause="live", got ${JSON.stringify(stuck.events?.filter(e => e.what === "stuck"))}`)
    need(stuck.pushed !== undefined, "pushed must remain set while stuck after push.")
    const judgesBefore = c.turns.filter(t => t.title.includes("[JUDGE")).length

    // Try again goes back to going with fresh timer (not Judge), then delivers.
    const oldPushed = stuck.pushed!
    answer = { commit: stuck.commit! }
    c.act(stuck, "again")
    const resumed = c.store.get("quest", q.id)!
    need(resumed.state === "going" && (resumed.pushed ?? 0) >= oldPushed, "Try again after push must return to going with new timer.")
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(c.turns.filter(t => t.title.includes("[JUDGE")).length === judgesBefore, "Try again after push must not re-run Judge.")
    need(done.state === "delivered", "Quest must deliver after Try again.")

    // Words added when stuck after push clear pushed, run a new task, re-judge, re-push, and go live again.
    answer = { why: "The address answered with HTTP 502." }
    const q2 = c.post(p, { title: "Stuck then add words", goal: "status.txt updated" })
    const stuck2 = await c.waitFor(q2.id, x => x.state === "stuck")
    need(stuck2.why?.includes("does not answer") && stuck2.why?.includes("HTTP 502"), `Expected unreachable reason, got: ${stuck2.why}`)
    const judges2Before = c.turns.filter(t => t.title.includes(`[Q${q2.n}][JUDGE`)).length
    quests.liveTiming.waitMs = 30_000
    const afterAdd = quests.add(stuck2, "Fix health check")
    need(afterAdd.id === q2.id && afterAdd.pushed === undefined, "Adding words when stuck after push must clear pushed.")
    const g2 = await c.waitFor(q2.id, x => x.state === "going" && !!x.commit && x.commit !== stuck2.commit)
    need(c.turns.filter(t => t.title.includes(`[Q${q2.n}][JUDGE`)).length > judges2Before, "Must re-judge after adding words to stuck quest.")
    answer = { commit: g2.commit! }
    await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)

    // Stop while going stops waiting with why saying it is on main.
    answer = { commit: "abc123def9999" }
    const q3 = c.post(p, { title: "Stop while going", goal: "status.txt updated" })
    const g3 = await c.waitFor(q3.id, x => x.state === "going")
    c.act(g3, "stop")
    const stopped3 = await c.waitFor(q3.id, x => x.state === "stopped" && !!x.cleaned)
    need(stopped3.why?.includes("on main"), `Stopped going quest must say it is on main, got: ${stopped3.why}`)

    // Removing project.live while going delivers it immediately.
    const q4 = c.post(p, { title: "Remove live while going", goal: "status.txt updated" })
    await c.waitFor(q4.id, x => x.state === "going")
    c.store.save("project", { ...c.store.get("project", p.id)!, live: undefined })
    await c.waitFor(q4.id, x => x.state === "delivered" && !!x.cleaned)
  })

  await scenario("restart in the middle of going finishes delivery cleanly", async c => {
    quests.liveTiming.pollMs = 20
    quests.liveTiming.waitMs = 30_000
    const p = c.project({ push: "alone", live: "https://self.example.com/health" })
    const oldCommit = c.mainCommit(p)
    c.probe.running = async () => ({ commit: oldCommit })

    c.agent(byRole({
      leader: json({
        summary: "Write restart.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write restart", brief: "Write restart.txt", role: "builder", done_means: "restart.txt exists", files: ["restart.txt"], after: [] }],
        tests: ["restart.txt exists"],
        ask: false,
      }),
      builder: t => {
        t.write("restart.txt", "survived\n")
        t.ship("Write restart.txt")
        return json({ done: true, summary: "Wrote restart.txt", checks: [{ what: "cat restart.txt", passed: true, saw: "survived" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["restart.txt exists"], problems: [] }),
    }))

    const q = c.post(p, { title: "Restart while going", goal: "restart.txt is live after restart" })
    const g = await c.waitFor(q.id, x => x.state === "going" && !!x.commit && !!x.pushed)
    const commit = g.commit!

    // Spawn a fresh Bun process reading the persisted SQLite store with empty in-memory state.
    const childScript = `${root}/restart-check.ts`
    writeFileSync(childScript, `import * as store from ${JSON.stringify(join(import.meta.dir, "../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../src/quests.ts"))}
import * as going from ${JSON.stringify(join(import.meta.dir, "../src/going.ts"))}

const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() })
const loaded = store.get("quest", ${JSON.stringify(q.id)})
if (!loaded || loaded.state !== "going" || loaded.commit !== ${JSON.stringify(commit)} || !loaded.pushed) {
  throw new Error("Persisted going quest missing after restart: " + JSON.stringify(loaded))
}
quests.liveTiming.pollMs = 20
going.probe.running = async () => ({ commit: ${JSON.stringify(commit)} })
for (const end = Date.now() + 20_000; Date.now() < end;) {
  quests.tick()
  const cur = store.get("quest", ${JSON.stringify(q.id)})
  if (cur?.state === "delivered" && cur.cleaned) process.exit(0)
  await Bun.sleep(40)
}
throw new Error("Restarted engine did not deliver going quest: " + JSON.stringify(store.get("quest", ${JSON.stringify(q.id)})))
`)
    const proc = Bun.spawnSync([process.execPath, childScript], {
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
    })
    // Keep parent in-memory store in sync so subsequent scenarios do not re-tick this quest.
    c.store.show("quest", { ...g, state: "delivered", ended: Date.now(), why: undefined, closed: true, cleaned: true })
    need(proc.exitCode === 0, `Restarted child failed: ${new TextDecoder().decode(proc.stderr || proc.stdout)}`)
    const refs = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", `refs/heads/ichor/q${q.n}*`]).trim()
    need(!refs, `Expected quest branches cleaned up after restart, still found: ${refs}`)
  })

  await scenario("judge pictures are kept up to 8 total and finish cleans parked refs and -parked branches", async c => {
    const p = c.project({ push: "alone" })
    const mkShot = (name: string) => {
      const path = `${root}/ichor/shots/${name}.png`
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, TINY_PNG)
      return path
    }
    let judgeSawShotHint = false, judgeThread = ""
    c.agent(byRole({
      leader: json({
        summary: "Two visual tasks.",
        hard: 1,
        tasks: [
          { n: 1, title: "Visual one", brief: "Write v1.txt", role: "builder", done_means: "v1.txt exists", files: ["v1.txt"], after: [] },
          { n: 2, title: "Visual two", brief: "Write v2.txt", role: "builder", done_means: "v2.txt exists", files: ["v2.txt"], after: [1] },
        ],
        tests: ["v1.txt and v2.txt exist"],
        ask: false,
      }),
      builder: t => {
        const idx = t.title.includes("one") ? 1 : 2
        t.write(`v${idx}.txt`, `v${idx}\n`)
        t.ship(`Add v${idx}`)
        return json({
          done: true,
          summary: `Built visual ${idx}`,
          checks: [{ what: `cat v${idx}.txt`, passed: true, saw: `v${idx}` }],
          shots: [
            { file: mkShot(`b${idx}-a`), what: `Builder ${idx} shot A` },
            { file: mkShot(`b${idx}-b`), what: `Builder ${idx} shot B` },
            { file: mkShot(`b${idx}-c`), what: `Builder ${idx} shot C` },
          ],
        })
      },
      check: passCheck,
      judge: t => {
        judgeSawShotHint = t.message.includes("$HOME/ichor/shots/") && t.message.includes('"shots"')
        judgeThread = t.thread
        // Seed a parked ref and a -parked branch on origin to verify finish() removes both.
        const head = t.git("rev-parse", "HEAD").trim()
        t.git("push", "-q", "origin", `${head}:${t3.parkedRef({ thread: t.thread })}`)
        t.git("push", "-q", "origin", `${head}:refs/heads/ichor/q${q.n}-1-extra-parked`)
        return json({
          passed: true,
          evidence: ["v1.txt and v2.txt verified visually"],
          problems: [],
          shots: [
            { file: "/etc/passwd", what: "Invalid shot must not block" },
            { file: mkShot("judge-1"), what: "Judge shot 1" },
            { file: mkShot("judge-2"), what: "Judge shot 2" },
            { file: mkShot("judge-3"), what: "Judge shot 3" },
            { file: mkShot("judge-4"), what: "Judge shot 4 (over cap of 8)" },
            { file: mkShot("judge-5"), what: "Judge shot 5 (over cap of 8)" },
          ],
        })
      },
    }))

    const q = c.post(p, { title: "Judge pictures and parked cleanup", goal: "Visual check with shots" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(judgeSawShotHint, "prompts.judge must mention $HOME/ichor/shots/ and shots.")
    need(done.shots && done.shots.length === 8, `Expected exactly 8 shots total (5 builder + 3 judge), got ${done.shots?.length}.`)
    const byBuilder = done.shots.filter(s => s.by === "builder")
    const byJudge = done.shots.filter(s => s.by === "judge")
    need(byBuilder.length === 5 && byJudge.length === 3, `Expected 5 builder and 3 judge shots, got ${byBuilder.length} and ${byJudge.length}.`)
    need(byJudge.every(s => s.n === undefined && s.what.startsWith("Judge shot ") && c.store.get("media", s.id)?.type === "image/png"), `Unexpected judge shots: ${JSON.stringify(byJudge)}`)

    const leftoverParked = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", t3.parkedRef({ thread: judgeThread }), `refs/heads/ichor/q${q.n}-*-parked`]).trim()
    need(!leftoverParked, `Expected parked refs and -parked branches to be removed by finish(), still found: ${leftoverParked}`)
  })

  await scenario("a refused thread is settled at a later try and only then cleaned is true", async c => {
    cleanupMod.cleanupTiming.waits = [180, 180, 180]
    const p = c.project({ push: "alone" })
    let builderThread = "", builderWorktree = ""
    c.agent(byRole({
      leader: json({
        summary: "Write late.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write late", brief: "Create late.txt", role: "builder", done_means: "late.txt exists", files: ["late.txt"], after: [] }],
        tests: ["late.txt exists"],
        ask: false,
      }),
      builder: t => {
        builderThread = t.thread
        builderWorktree = t.worktree
        // Keep builder thread unsettled during mergeAndFinish too.
        refuseSettle(t.thread, 5)
        t.write("late.txt", "late\n")
        t.ship("Add late.txt")
        return json({ done: true, summary: "Created late.txt", checks: [{ what: "cat late.txt", passed: true, saw: "late" }] })
      },
      check: passCheck,
      judge: () => {
        // Set exact remaining refusals for finish() tries 1 and 2; try 3 will succeed.
        refuseSettle(builderThread, 2)
        return json({ passed: true, evidence: ["late.txt exists"], problems: [] })
      },
    }))

    const q = c.post(p, { title: "Late settle", goal: "late.txt exists" })
    const afterTry1 = await c.waitFor(q.id, x => x.state === "delivered" && (x.cleanup?.tries ?? 0) === 1)
    need(!afterTry1.cleaned, "cleaned must remain false while a refused thread is waiting to retry.")
    need(!!afterTry1.cleanup?.next && afterTry1.cleanup.next > Date.now(), `Expected future next retry time, got ${JSON.stringify(afterTry1.cleanup)}`)
    need(afterTry1.cleanup.left.some(x => x.kind === "thread" && x.thread === builderThread && x.why.includes("still running background agents or commands")),
      `Expected refused thread in cleanup.left, got ${JSON.stringify(afterTry1.cleanup.left)}`)
    need(existsSync(builderWorktree), "Worktree of an unsettled thread must not be removed yet.")

    // Ticking before cleanup.next must not run finish() again.
    for (let i = 0; i < 3; i++) { quests.tick(); await Bun.sleep(15) }
    need(c.store.get("quest", q.id)?.cleanup?.tries === 1, "finish() must not run before cleanup.next.")

    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(done.cleanup?.tries === 3, `Expected 3 cleanup tries, saw ${done.cleanup?.tries}.`)
    need(done.cleanup.next === undefined && done.cleanup.left.length === 0, `Expected empty left and no next after settling, got ${JSON.stringify(done.cleanup)}`)
    need(readFakeThread(builderThread)?.settled === true, "Refused thread must now be settled.")
    need(!existsSync(builderWorktree), "Builder worktree must be removed once its thread settles.")
  })

  await scenario("a thread that always refuses ends as a stored left-over", async c => {
    cleanupMod.cleanupTiming.waits = [30, 30, 30]
    const p = c.project({ push: "alone" })
    let builderThread = "", builderWorktree = ""
    c.agent(byRole({
      leader: json({
        summary: "Write stuck-thread.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write file", brief: "Create stuck-thread.txt", role: "builder", done_means: "stuck-thread.txt exists", files: ["stuck-thread.txt"], after: [] }],
        tests: ["stuck-thread.txt exists"],
        ask: false,
      }),
      builder: t => {
        builderThread = t.thread
        builderWorktree = t.worktree
        refuseSettle(t.thread, -1)
        t.write("stuck-thread.txt", "ok\n")
        t.ship("Add stuck-thread.txt")
        return json({ done: true, summary: "Created stuck-thread.txt", checks: [{ what: "cat stuck-thread.txt", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["stuck-thread.txt exists"], problems: [] }),
    }))

    const q = c.post(p, { title: "Always refused thread", goal: "stuck-thread.txt exists" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(done.cleanup?.tries === 4 && done.cleanup.next === undefined, `Expected 4 tries and no next, got ${JSON.stringify(done.cleanup)}`)
    const leftThread = done.cleanup.left.find(x => x.kind === "thread" && x.thread === builderThread)
    need(leftThread?.kind === "thread" && leftThread.why.includes("still running background agents or commands") && !!leftThread.link && !!leftThread.title?.startsWith(`[Q${q.n}]`),
      `Expected stored left-over thread with link and title, got ${JSON.stringify(done.cleanup.left)}`)
    need(existsSync(builderWorktree), "Worktree of a thread that never settled must remain on disk.")
    const chatMsgs = c.store.all("message").filter(m => m.quest === q.id && /left over|not settled/i.test(m.text))
    need(chatMsgs.length === 0, `Cleanup left-overs must not post chat messages, saw: ${JSON.stringify(chatMsgs)}`)
  })

  await scenario("safe worktrees are gone while uncommitted, unpushed, ignored .env and outside ones stay and are named", async c => {
    const p = c.project({ push: "alone" }, { "README.md": "# Trial\n", ".gitignore": "node_modules/\n.env\n.env.example\n" })
    const projDir = `${root}/ichor/projects/${p.id}`
    let safeWt = "", dirtyWt = "", unpushedWt = "", outsideWt = "", siblingWt = "", envWt = "", sameEnvWt = "", exampleEnvWt = "", lockedWt = "", emptyEnvWt = "", builderWt = ""

    c.agent(byRole({
      leader: json({
        summary: "Write clean.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write clean", brief: "Create clean.txt", role: "builder", done_means: "clean.txt exists", files: ["clean.txt"], after: [] }],
        tests: ["clean.txt exists"],
        ask: false,
      }),
      builder: t => {
        builderWt = t.worktree
        // node_modules inside a safe worktree may go.
        mkdirSync(join(t.worktree, "node_modules/pkg"), { recursive: true })
        writeFileSync(join(t.worktree, "node_modules/pkg/index.js"), "export default 1\n")
        t.write("clean.txt", "clean\n")
        t.ship("Add clean.txt")
        return json({ done: true, summary: "Created clean.txt", checks: [{ what: "cat clean.txt", passed: true, saw: "clean" }] })
      },
      check: passCheck,
      judge: () => {
        const qNum = q.n
        safeWt = `${t3Home}/worktrees/q${qNum}-safe`
        dirtyWt = `${t3Home}/worktrees/q${qNum}-dirty`
        unpushedWt = `${t3Home}/worktrees/q${qNum}-unpushed`
        outsideWt = `${root}/outside-q${qNum}-wt`
        siblingWt = `${t3Home}/worktrees-sibling/q${qNum}-sib`
        envWt = `${t3Home}/worktrees/q${qNum}-env`
        sameEnvWt = `${t3Home}/worktrees/q${qNum}-env-same`
        exampleEnvWt = `${t3Home}/worktrees/q${qNum}-env-example`
        lockedWt = `${t3Home}/worktrees/q${qNum}-locked`
        emptyEnvWt = `${t3Home}/worktrees/q${qNum}-env-empty`
        mkdirSync(dirname(siblingWt), { recursive: true })

        // Hide untracked files in git config so cleanup must pass --untracked-files=all.
        gitCmd(["config", "status.showUntrackedFiles", "no"], projDir)

        gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-safe`, safeWt, "origin/main"], projDir)
        mkdirSync(join(safeWt, "node_modules/demo"), { recursive: true })
        writeFileSync(join(safeWt, "node_modules/demo/a.js"), "1\n")

        gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-dirty`, dirtyWt, "origin/main"], projDir)
        writeFileSync(join(dirtyWt, "uncommitted.txt"), "unsaved\n")

        gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-unpushed`, unpushedWt, "origin/main"], projDir)
        writeFileSync(join(unpushedWt, "local-only.txt"), "not pushed\n")
        gitCmd(["add", "local-only.txt"], unpushedWt)
        gitCmd(["commit", "-q", "-m", "Local unpushed commit"], unpushedWt)

        gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-outside`, outsideWt, "origin/main"], projDir)
        gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-sib`, siblingWt, "origin/main"], projDir)

        gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-env`, envWt, "origin/main"], projDir)
        writeFileSync(join(envWt, ".env"), "LOCAL_VALUE=123\n")

        // Identical to the project's main checkout .env: must still stay.
        writeFileSync(join(projDir, ".env"), "SHARED_VALUE=1\n")
        gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-env-same`, sameEnvWt, "origin/main"], projDir)
        writeFileSync(join(sameEnvWt, ".env"), "SHARED_VALUE=1\n")

        // Ignored .env.example with content: must still stay.
        gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-env-example`, exampleEnvWt, "origin/main"], projDir)
        writeFileSync(join(exampleEnvWt, ".env.example"), "EXAMPLE_KEY=abc\n")

        // Locked worktree: must stay.
        gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-locked`, lockedWt, "origin/main"], projDir)
        gitCmd(["worktree", "lock", lockedWt], projDir)

        // Empty ignored .env: must go.
        gitCmd(["worktree", "add", "-q", "-b", `ichor/q${qNum}-env-empty`, emptyEnvWt, "origin/main"], projDir)
        writeFileSync(join(emptyEnvWt, ".env"), "")

        return json({ passed: true, evidence: ["clean.txt exists"], problems: [] })
      },
    }))

    const q = c.post(p, { title: "Worktree safety rules", goal: "clean.txt exists" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(done.cleanup?.tries === 1 && done.cleanup.next === undefined, `Rule-kept worktrees must be final on try 1, got ${JSON.stringify(done.cleanup)}`)
    need(!existsSync(safeWt), `Safe worktree should be removed: ${safeWt}`)
    need(!existsSync(builderWt), `Builder worktree with node_modules should be removed: ${builderWt}`)
    need(!existsSync(emptyEnvWt), `Worktree with empty ignored .env should be removed: ${emptyEnvWt}`)

    const kept = done.cleanup.left.filter(x => x.kind === "worktree")
    for (const [label, wtPath, match] of [
      ["uncommitted", dirtyWt, /uncommitted/i],
      ["unpushed", unpushedWt, /not on origin/i],
      ["outside", outsideWt, /outside/i],
      ["sibling prefix", siblingWt, /outside/i],
      ["ignored .env", envWt, /\.env/i],
      ["identical .env", sameEnvWt, /\.env/i],
      ["ignored .env.example", exampleEnvWt, /\.env/i],
      ["locked", lockedWt, /locked/i],
    ] as const) {
      need(existsSync(wtPath), `${label} worktree must stay on disk: ${wtPath}`)
      const rec = kept.find(x => x.path === wtPath)
      need(rec && rec.final === true && !!rec.server && match.test(rec.why),
        `${label} worktree must be stored in cleanup.left with server, path and reason, got ${JSON.stringify(kept)}`)
    }
  })

  await scenario("worktree of quest 10 is untouched when quest 1 is cleaned", async c => {
    const p = c.project({ push: "alone" })
    const projDir = `${root}/ichor/projects/${p.id}`
    mkdirSync(dirname(projDir), { recursive: true })
    gitCmd(["clone", "-q", p.url, projDir])

    const wtQ1 = `${t3Home}/worktrees/q1-safe-only`
    const wtQ10 = `${t3Home}/worktrees/q10-safe-other`
    const wtGod = `${t3Home}/worktrees/god-keep`
    const wtCare = `${t3Home}/worktrees/care-keep`
    const wtDetached = `${t3Home}/worktrees/detached-keep`
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q1-1-safe", wtQ1, "origin/main"], projDir)
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q10-1-safe", wtQ10, "origin/main"], projDir)
    gitCmd(["worktree", "add", "-q", "-b", "ichor/god-1", wtGod, "origin/main"], projDir)
    gitCmd(["worktree", "add", "-q", "-b", "ichor/care-1", wtCare, "origin/main"], projDir)
    gitCmd(["worktree", "add", "-q", "--detach", wtDetached, "origin/main"], projDir)

    // Seed an unsettled [Q1] thread and an unsettled [Q10] thread on this project.
    const tQ1 = `thr-q1-${c.store.newId()}`
    const tQ10 = `thr-q10-${c.store.newId()}`
    mkdirSync(`${t3Home}/threads`, { recursive: true })
    writeFileSync(`${t3Home}/threads/${tQ1}.json`, JSON.stringify({
      threadId: tQ1, projectDir: projDir, title: "[Q1][T1][BUILDER] First", status: "completed",
      link: `t3://trial/${tQ1}`, branch: "ichor/q1-1-safe", worktree: wtQ1, updatedAt: new Date().toISOString(), settled: false,
    }))
    writeFileSync(`${t3Home}/threads/${tQ10}.json`, JSON.stringify({
      threadId: tQ10, projectDir: projDir, title: "[Q10][T1][BUILDER] Tenth", status: "completed",
      link: `t3://trial/${tQ10}`, branch: "ichor/q10-1-safe", worktree: wtQ10, updatedAt: new Date().toISOString(), settled: false,
    }))

    const q1 = c.store.save("quest", {
      id: c.store.newId(), n: 1, project: p.id, title: "Quest one", goal: "Clean only q1",
      state: "delivered", round: 1, at: Date.now() - 10_000, ended: Date.now(), closed: true, cleaned: false,
    })
    const done = await c.waitFor(q1.id, x => !!x.cleaned)
    need(!existsSync(wtQ1), "Quest 1 safe worktree must be removed.")
    need(readFakeThread(tQ1)?.settled === true, "Quest 1 thread must be settled.")
    need(existsSync(wtQ10), "Quest 10 worktree must be untouched when quest 1 is cleaned.")
    need(readFakeThread(tQ10)?.settled === false, "Quest 10 thread must remain unsettled when quest 1 is cleaned.")
    need(existsSync(wtGod) && existsSync(wtCare) && existsSync(wtDetached), "God, care and detached worktrees must stay untouched.")
    need(done.cleanup?.left.length === 0, `Quest 1 cleanup.left must not list other quests or god/care/detached, got ${JSON.stringify(done.cleanup?.left)}`)
  })

  await scenario("an old cleaned quest is done once and not twice", async c => {
    const p = c.project({ push: "alone" })
    const projDir = `${root}/ichor/projects/${p.id}`
    mkdirSync(dirname(projDir), { recursive: true })
    gitCmd(["clone", "-q", p.url, projDir])

    // Push a remote branch for an old stopped quest; sweepOld must NOT delete it.
    gitCmd(["push", "-q", "origin", "origin/main:refs/heads/ichor/q42-1-keep"], projDir)
    const wtOld = `${t3Home}/worktrees/q42-old-safe`
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q42-1-keep", wtOld, "origin/ichor/q42-1-keep"], projDir)

    const tOld = `thr-q42-${c.store.newId()}`
    mkdirSync(`${t3Home}/threads`, { recursive: true })
    writeFileSync(`${t3Home}/threads/${tOld}.json`, JSON.stringify({
      threadId: tOld, projectDir: projDir, title: "[Q42][T1][BUILDER] Old work", status: "completed",
      link: `t3://trial/${tOld}`, branch: "ichor/q42-1-keep", worktree: wtOld, updatedAt: new Date().toISOString(), settled: false,
    }))

    const qOld = c.store.save("quest", {
      id: c.store.newId(), n: 42, project: p.id, title: "Old stopped quest", goal: "Swept once",
      state: "stopped", round: 1, at: Date.now() - 86_400_000, ended: Date.now() - 80_000_000, closed: true, cleaned: true,
    })

    const swept = await c.waitFor(qOld.id, x => !!x.cleanup)
    need(swept.cleaned === true && swept.cleanup?.tries === 1 && swept.cleanup.next === undefined,
      `Expected old quest cleaned once with record, got ${JSON.stringify(swept.cleanup)}`)
    need(readFakeThread(tOld)?.settled === true, "Old quest's unsettled thread must be settled.")
    need(!existsSync(wtOld), "Old quest's safe worktree must be removed.")
    const remoteRef = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q42-1-keep"]).trim()
    need(remoteRef === "refs/heads/ichor/q42-1-keep", `Remote branch of old stopped quest must NOT be deleted, got: ${remoteRef}`)

    // Add another safe worktree afterwards and tick repeatedly: the cleanup record must prevent a second run.
    const wtLater = `${t3Home}/worktrees/q42-later`
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q42-2-later", wtLater, "origin/main"], projDir)
    let saves = 0
    const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.id === qOld.id) saves++ })
    for (let i = 0; i < 6; i++) { quests.tick(); await Bun.sleep(40) }
    off()
    need(saves === 0, `Old cleaned quest must not be cleaned twice (saw ${saves} saves).`)
    need(existsSync(wtLater), "Second pass must not run once cleanup record exists.")
  })

  await scenario("an old quest is tried again when its server was away", async c => {
    cleanupMod.cleanupTiming.waits = [120, 120, 120]
    const p = c.project({ push: "alone" })
    const projDir = `${root}/ichor/projects/${p.id}`
    mkdirSync(dirname(projDir), { recursive: true })
    gitCmd(["clone", "-q", p.url, projDir])

    const hero = c.store.save("leader", {
      id: c.store.newId(), project: p.id, name: "Mira", field: "Cleanup", avatar: 1,
      xp: 40, level: 2, delivered: 1, memory: [], skills: [], at: Date.now() - 100_000,
    })

    // Old stopped quest with a remote branch that must stay, plus an old delivered quest without closed:true.
    gitCmd(["push", "-q", "origin", "origin/main:refs/heads/ichor/q43-1-keep"], projDir)
    const wtStop = `${t3Home}/worktrees/q43-old-stop`
    const wtDone = `${t3Home}/worktrees/q44-old-done`
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q43-1-keep", wtStop, "origin/ichor/q43-1-keep"], projDir)
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q44-1-done", wtDone, "origin/main"], projDir)

    const tStop = `thr-q43-${c.store.newId()}`
    const tDone = `thr-q44-${c.store.newId()}`
    mkdirSync(`${t3Home}/threads`, { recursive: true })
    writeFileSync(`${t3Home}/threads/${tStop}.json`, JSON.stringify({
      threadId: tStop, projectDir: projDir, title: "[Q43][T1][BUILDER] Old stopped", status: "completed",
      link: `t3://trial/${tStop}`, branch: "ichor/q43-1-keep", worktree: wtStop, updatedAt: new Date().toISOString(), settled: false,
    }))
    writeFileSync(`${t3Home}/threads/${tDone}.json`, JSON.stringify({
      threadId: tDone, projectDir: projDir, title: "[Q44][T1][BUILDER] Old delivered", status: "completed",
      link: `t3://trial/${tDone}`, branch: "ichor/q44-1-done", worktree: wtDone, updatedAt: new Date().toISOString(), settled: false,
    }))

    // First pass finds all servers not answering.
    offlineServers = true
    syncServerLoads()

    const qStop = c.store.save("quest", {
      id: c.store.newId(), n: 43, project: p.id, title: "Old stopped away", goal: "Retry when server returns",
      hero: hero.id, state: "stopped", round: 1, at: Date.now() - 86_400_000, ended: Date.now() - 80_000_000, cleaned: true,
    })
    const qDone = c.store.save("quest", {
      id: c.store.newId(), n: 44, project: p.id, title: "Old delivered away", goal: "Retry without extra points",
      hero: hero.id, state: "delivered", round: 1, at: Date.now() - 86_400_000, ended: Date.now() - 79_000_000, cleaned: true,
    })

    const stopTry1 = await c.waitFor(qStop.id, x => (x.cleanup?.tries ?? 0) === 1)
    const doneTry1 = await c.waitFor(qDone.id, x => (x.cleanup?.tries ?? 0) === 1)
    for (const [label, q1] of [["stopped", stopTry1], ["delivered", doneTry1]] as const) {
      need(q1.closed === true && q1.cleaned === false, `${label} old quest must set closed:true and cleaned:false on retryable first pass, got ${JSON.stringify(q1)}`)
      need(!!q1.cleanup?.next && q1.cleanup.left.some(x => x.kind === "server"), `${label} old quest must record next retry and server left-over, got ${JSON.stringify(q1.cleanup)}`)
    }
    need(existsSync(wtStop) && existsSync(wtDone), "Worktrees must stay while server is away.")
    need(readFakeThread(tStop)?.settled === false && readFakeThread(tDone)?.settled === false, "Threads must stay unsettled while server is away.")

    // Server comes back: normal finish() retries settle the threads and remove the worktrees.
    offlineServers = false
    syncServerLoads()

    const stopFinal = await c.waitFor(qStop.id, x => !!x.cleaned)
    const doneFinal = await c.waitFor(qDone.id, x => !!x.cleaned)
    need((stopFinal.cleanup?.tries ?? 0) >= 2 && stopFinal.cleanup?.next === undefined && stopFinal.cleanup?.left.length === 0,
      `Expected old stopped quest cleaned on retry, got ${JSON.stringify(stopFinal.cleanup)}`)
    need((doneFinal.cleanup?.tries ?? 0) >= 2 && doneFinal.cleanup?.next === undefined && doneFinal.cleanup?.left.length === 0,
      `Expected old delivered quest cleaned on retry, got ${JSON.stringify(doneFinal.cleanup)}`)
    need(readFakeThread(tStop)?.settled === true && readFakeThread(tDone)?.settled === true, "Threads must be settled after server returns.")
    need(!existsSync(wtStop) && !existsSync(wtDone), "Safe worktrees must be removed after server returns.")

    const heroAfter = c.store.get("leader", hero.id)!
    need(heroAfter.xp === 40 && heroAfter.delivered === 1, `Leader points must not change on old quest retry, got xp=${heroAfter.xp} delivered=${heroAfter.delivered}`)
    const remoteRef = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q43-1-keep"]).trim()
    need(remoteRef === "refs/heads/ichor/q43-1-keep", `Remote branch of old stopped quest must stay on origin, got: ${remoteRef}`)
  })

  await scenario("a settle that fails with command not found does not count as settled", async c => {
    cleanupMod.cleanupTiming.waits = [120, 120, 120]
    const p = c.project({ push: "alone" })
    const projDir = `${root}/ichor/projects/${p.id}`
    mkdirSync(dirname(projDir), { recursive: true })
    gitCmd(["clone", "-q", p.url, projDir])

    const wt = `${t3Home}/worktrees/q45-cmd-not-found`
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q45-1-cmd", wt, "origin/main"], projDir)
    const tid = `thr-q45-${c.store.newId()}`
    mkdirSync(`${t3Home}/threads`, { recursive: true })
    writeFileSync(`${t3Home}/threads/${tid}.json`, JSON.stringify({
      threadId: tid, projectDir: projDir, title: "[Q45][T1][BUILDER] Command missing", status: "completed",
      link: `t3://trial/${tid}`, branch: "ichor/q45-1-cmd", worktree: wt, updatedAt: new Date().toISOString(), settled: false,
    }))

    // Direct check: "command not found" must fail settle, while "Thread ... is no longer available" counts as settled.
    refuseSettle(tid, 2, "bash: line 1: t3: command not found")
    const direct = await t3.settle({ server: "alpha", thread: tid })
    need(!direct.ok && /command not found/i.test(direct.why ?? ""), `Expected settle to fail on 'command not found', got ${JSON.stringify(direct)}`)
    need(readFakeThread(tid)?.settled === false, "Thread must stay unsettled when settle fails with 'command not found'.")
    const goneRes = await t3.settle({ server: "alpha", thread: "thr-never-existed" })
    need(goneRes.ok, `Missing thread ('no longer available') should count as settled, got ${JSON.stringify(goneRes)}`)

    // End-to-end check: cleanQuest must retry after 'command not found' instead of marking cleaned.
    const q = c.store.save("quest", {
      id: c.store.newId(), n: 45, project: p.id, title: "Command not found settle", goal: "Do not treat command not found as settled",
      state: "delivered", round: 1, at: Date.now() - 10_000, ended: Date.now(), closed: true, cleaned: false,
    })
    const try1 = await c.waitFor(q.id, x => (x.cleanup?.tries ?? 0) === 1)
    need(!try1.cleaned && !!try1.cleanup?.next, `Quest must not be cleaned after 'command not found', got ${JSON.stringify(try1.cleanup)}`)
    need(try1.cleanup.left.some(x => x.kind === "thread" && x.thread === tid && /command not found/i.test(x.why)),
      `Expected 'command not found' thread in cleanup.left, got ${JSON.stringify(try1.cleanup.left)}`)
    need(existsSync(wt), "Worktree must stay while its thread failed with 'command not found'.")

    const done = await c.waitFor(q.id, x => !!x.cleaned)
    need((done.cleanup?.tries ?? 0) === 2 && done.cleanup?.left.length === 0, `Expected settle to succeed on try 2, got ${JSON.stringify(done.cleanup)}`)
    need(readFakeThread(tid)?.settled === true && !existsSync(wt), "Thread must settle and worktree must go on try 2.")
  })

  await scenario("finish removes builder worktree before deleting origin branches and keeps them during retries", async c => {
    cleanupMod.cleanupTiming.waits = [120, 120, 120]
    const p = c.project({ push: "alone" })
    const projDir = `${root}/ichor/projects/${p.id}`
    mkdirSync(dirname(projDir), { recursive: true })
    gitCmd(["clone", "-q", p.url, projDir])

    // Seed two builder branches on origin whose commits are NOT on origin/main (like a rebased/squashed builder branch).
    const wtA = `${t3Home}/worktrees/q50-builder-a`
    const wtB = `${t3Home}/worktrees/q50-builder-b`
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q50-1-aaa", wtA, "origin/main"], projDir)
    writeFileSync(join(wtA, "a.txt"), "only-on-builder-a\n")
    gitCmd(["add", "a.txt"], wtA)
    gitCmd(["commit", "-q", "-m", "Builder A commit"], wtA)
    gitCmd(["push", "-q", "-u", "origin", "HEAD:ichor/q50-1-aaa"], wtA)

    gitCmd(["worktree", "add", "-q", "-b", "ichor/q50-2-bbb", wtB, "origin/main"], projDir)
    writeFileSync(join(wtB, "b.txt"), "only-on-builder-b\n")
    gitCmd(["add", "b.txt"], wtB)
    gitCmd(["commit", "-q", "-m", "Builder B commit"], wtB)
    gitCmd(["push", "-q", "-u", "origin", "HEAD:ichor/q50-2-bbb"], wtB)
    gitCmd(["push", "-q", "origin", "origin/main:refs/heads/ichor/q50"], projDir)

    const tidB = `thr-q50-b-${c.store.newId()}`
    mkdirSync(`${t3Home}/threads`, { recursive: true })
    writeFileSync(`${t3Home}/threads/${tidB}.json`, JSON.stringify({
      threadId: tidB, projectDir: projDir, title: "[Q50][T2][BUILDER] Second", status: "completed",
      link: `t3://trial/${tidB}`, branch: "ichor/q50-2-bbb", worktree: wtB, updatedAt: new Date().toISOString(), settled: false,
    }))
    refuseSettle(tidB, 1)

    const q = c.store.save("quest", {
      id: c.store.newId(), n: 50, project: p.id, title: "Look before deleting", goal: "Remove worktrees before deleting branches",
      state: "delivered", round: 1, at: Date.now() - 10_000, ended: Date.now(), closed: true, cleaned: false,
    })

    // Try 1: wtA is removed (commit is still on origin/ichor/q50-1-aaa), wtB waits for its thread, and origin branches STAY.
    const try1 = await c.waitFor(q.id, x => (x.cleanup?.tries ?? 0) === 1)
    need(!try1.cleaned && !!try1.cleanup?.next, `Expected retry scheduled on try 1, got ${JSON.stringify(try1)}`)
    need(!existsSync(wtA), "Settled builder worktree whose commit is only on its branch must be removed on try 1.")
    need(existsSync(wtB), "Unsettled builder worktree must stay until its thread settles.")
    const refsAfterTry1 = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q50", "refs/heads/ichor/q50-*"]).trim().split("\n").filter(Boolean)
    need(refsAfterTry1.includes("refs/heads/ichor/q50-2-bbb") && refsAfterTry1.includes("refs/heads/ichor/q50"),
      `Origin branches must remain while cleanup retries are planned, saw: ${JSON.stringify(refsAfterTry1)}`)

    // Try 2: tidB settles, wtB is removed (still finds commit on origin!), and THEN all q50 origin branches are deleted.
    const done = await c.waitFor(q.id, x => !!x.cleaned)
    need(done.cleanup?.tries === 2 && done.cleanup.left.length === 0, `Expected clean finish on try 2, got ${JSON.stringify(done.cleanup)}`)
    need(!existsSync(wtB), "Builder worktree B must be removed on try 2 while its branch is still on origin.")
    const refsAfterDone = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q50", "refs/heads/ichor/q50-*"]).trim()
    need(!refsAfterDone, `Expected all q50 origin branches deleted after final cleanup, still found: ${refsAfterDone}`)

    // Failed branch deletion must NOT save cleaned: true, and retrying must succeed harmlessly.
    const p2 = c.project({ push: "alone" })
    const projDir2 = `${root}/ichor/projects/${p2.id}`
    mkdirSync(dirname(projDir2), { recursive: true })
    gitCmd(["clone", "-q", p2.url, projDir2])
    const wtFail = `${t3Home}/worktrees/q51-fail-del`
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q51-1-aaa", wtFail, "origin/main"], projDir2)
    writeFileSync(join(wtFail, "f.txt"), "only-on-q51\n")
    gitCmd(["add", "f.txt"], wtFail)
    gitCmd(["commit", "-q", "-m", "q51 commit"], wtFail)
    gitCmd(["push", "-q", "-u", "origin", "HEAD:ichor/q51-1-aaa"], wtFail)

    const marker = `${root}/q51-hook-failed-once`
    const hook = join(p2.url, "hooks", "pre-receive")
    writeFileSync(hook, `#!/usr/bin/env bash\nif [ ! -f "${marker}" ]; then touch "${marker}"; echo "temporary push failure" >&2; exit 1; fi\n`)
    chmodSync(hook, 0o755)

    const q2 = c.store.save("quest", {
      id: c.store.newId(), n: 51, project: p2.id, title: "Failed branch delete retries", goal: "Do not mark cleaned if branch delete fails",
      state: "delivered", round: 1, at: Date.now() - 10_000, ended: Date.now(), closed: true, cleaned: false,
    })
    await c.waitUntil("pre-receive hook rejected first delete", () => existsSync(marker))
    await Bun.sleep(150)
    const afterErr = c.store.get("quest", q2.id)!
    need(!afterErr.cleaned, "cleaned must remain false when branch deletion throws.")
    need(!existsSync(wtFail), "Worktree was already removed before branch deletion failed.")
    const refsStillThere = gitCmd(["--git-dir", p2.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q51-*"]).trim()
    need(refsStillThere === "refs/heads/ichor/q51-1-aaa", `Expected branch still on origin after failed delete, got: ${refsStillThere}`)

    const q2Done = await c.waitFor(q2.id, x => !!x.cleaned, 15_000)
    need(q2Done.cleaned === true, "Quest must become cleaned once retried branch deletion succeeds.")
    const refsGone = gitCmd(["--git-dir", p2.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q51-*"]).trim()
    need(!refsGone, `Expected q51 branch deleted after retry, still found: ${refsGone}`)
  })

  await scenario("resuming a stopped quest during cleanup keeps its branches and parked refs", async c => {
    const p = c.project({ push: "alone" })
    const projDir = `${root}/ichor/projects/${p.id}`
    mkdirSync(dirname(projDir), { recursive: true })
    gitCmd(["clone", "-q", p.url, projDir])

    const parkedThread = `thr-q52-park-${c.store.newId()}`
    gitCmd(["push", "-q", "origin", "origin/main:refs/heads/ichor/q52-1-keep"], projDir)
    gitCmd(["push", "-q", "origin", "origin/main:refs/heads/ichor/q52-1-abc-parked"], projDir)
    gitCmd(["push", "-q", "origin", `origin/main:${t3.parkedRef({ thread: parkedThread })}`], projDir)

    const wt = `${t3Home}/worktrees/q52-stopped`
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q52-1-keep", wt, "origin/ichor/q52-1-keep"], projDir)

    const ended = Date.now() - 5_000
    const q = c.store.save("quest", {
      id: c.store.newId(), n: 52, project: p.id, title: "Stopped then resumed", goal: "Keep refs when resumed mid-cleanup",
      state: "stopped", round: 1, at: Date.now() - 10_000, ended, closed: true, cleaned: false, threads: [parkedThread],
    } as Kept)

    // Start cleanQuest with a deletion callback, and press Try again immediately while cleanQuest is awaiting the server.
    let deleteCalled = false
    const inFlight = cleanupMod.cleanQuest(q, { after: async () => { deleteCalled = true } })
    c.act(q, "again")
    await inFlight

    need(!deleteCalled, "Branch deletion must not run after a stopped quest is resumed with Try again.")
    const resumed = c.store.get("quest", q.id)!
    need((resumed.state === "posted" || resumed.state === "planning") && !resumed.cleaned && !resumed.ended, `Expected resumed quest active, got ${JSON.stringify(resumed)}`)
    need(existsSync(wt), "Worktree must stay when quest is resumed mid-cleanup.")
    const refs = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q52-*", t3.parkedRef({ thread: parkedThread })]).trim().split("\n").filter(Boolean)
    need(
      refs.includes("refs/heads/ichor/q52-1-keep")
      && refs.includes("refs/heads/ichor/q52-1-abc-parked")
      && refs.includes(t3.parkedRef({ thread: parkedThread })),
      `All refs must remain intact when quest is resumed, saw: ${JSON.stringify(refs)}`,
    )

    // Even if stopped a second time (new ended timestamp) while an older cleanup is in flight, stillOver() rejects it.
    const ended2 = Date.now()
    const qAgain = c.store.save("quest", { ...resumed, state: "stopped", ended: ended2, closed: true, cleaned: false, threads: [parkedThread] } as Kept)
    let deleteCalled2 = false
    const inFlight2 = cleanupMod.cleanQuest(qAgain, { after: async () => { deleteCalled2 = true } })
    c.store.save("quest", { ...qAgain, ended: ended2 + 1 })
    await inFlight2
    need(!deleteCalled2, "Branch deletion must not run when quest ended timestamp changed mid-cleanup.")

    // Once stopped for good, finish() removes the safe worktree and deletes only -parked branch + parked ref (keeps ichor/q52-1-keep).
    const stoppedDone = await c.waitFor(qAgain.id, x => !!x.cleaned)
    need(stoppedDone.cleanup?.left.length === 0 && !existsSync(wt), `Expected stopped quest worktree removed, got ${JSON.stringify(stoppedDone.cleanup)}`)
    const refsAfterStop = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", "refs/heads/ichor/q52-*", t3.parkedRef({ thread: parkedThread })]).trim().split("\n").filter(Boolean)
    need(refsAfterStop.length === 1 && refsAfterStop[0] === "refs/heads/ichor/q52-1-keep",
      `Stopped quest must delete only -parked branch and parked ref, still found: ${JSON.stringify(refsAfterStop)}`)
  })

  await scenario("untouched plan, judge and check worktrees go when commit is not on origin while modified or builder ones stay", async c => {
    const p = c.project({ push: "alone" })
    const projDir = `${root}/ichor/projects/${p.id}`
    mkdirSync(dirname(projDir), { recursive: true })
    gitCmd(["clone", "-q", p.url, projDir])

    // Create a local commit C that is NOT on any origin branch (as happens when a quest/builder branch was already gone or force-pushed).
    gitCmd(["checkout", "-q", "--detach", "origin/main"], projDir)
    writeFileSync(join(projDir, "off-origin.txt"), "not on origin\n")
    gitCmd(["add", "off-origin.txt"], projDir)
    gitCmd(["commit", "-q", "-m", "Commit not on origin"], projDir)
    const offOrigin = gitCmd(["rev-parse", "HEAD"], projDir).trim()
    gitCmd(["checkout", "-q", "main"], projDir)

    // Worktrees that MUST be removed (clean, untouched plan/judge/check/task-check):
    const wtPlan = `${t3Home}/worktrees/q53-plan`
    const wtJudge = `${t3Home}/worktrees/q53-judge`
    const wtCheck = `${t3Home}/worktrees/q53-check`
    const wtTaskCheck = `${t3Home}/worktrees/q53-3-check`
    const wtCheckViaOrigin = `${t3Home}/worktrees/q53-4-check-jump`
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-plan-1", wtPlan, offOrigin], projDir)
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-judge-2", wtJudge, offOrigin], projDir)
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-check-1", wtCheck, offOrigin], projDir)
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-3-check-1si6m", wtTaskCheck, offOrigin], projDir)
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-4-check-jump", wtCheckViaOrigin, offOrigin], projDir)
    // Switching to an origin commit and back to start commit leaves only start + origin commits in HEAD log -> still removable.
    gitCmd(["reset", "-q", "--hard", "origin/main"], wtCheckViaOrigin)
    gitCmd(["reset", "-q", "--hard", offOrigin], wtCheckViaOrigin)

    // Worktrees that MUST STAY:
    const wtCheckCommitted = `${t3Home}/worktrees/q53-5-check-commit`
    const wtCheckResetBack = `${t3Home}/worktrees/q53-6-check-reset`
    const wtCheckNoLog = `${t3Home}/worktrees/q53-7-check-nolog`
    const wtCheckDirty = `${t3Home}/worktrees/q53-8-check-dirty`
    const wtBuilder = `${t3Home}/worktrees/q53-1-builder`
    const wtBadMiddle = `${t3Home}/worktrees/q53-1-bad-check`

    gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-5-check-commit", wtCheckCommitted, offOrigin], projDir)
    writeFileSync(join(wtCheckCommitted, "extra.txt"), "local commit\n")
    gitCmd(["add", "extra.txt"], wtCheckCommitted)
    gitCmd(["commit", "-q", "-m", "Unpushed check commit"], wtCheckCommitted)

    gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-6-check-reset", wtCheckResetBack, offOrigin], projDir)
    writeFileSync(join(wtCheckResetBack, "wip.txt"), "committed then reset\n")
    gitCmd(["add", "wip.txt"], wtCheckResetBack)
    gitCmd(["commit", "-q", "-m", "Dropped unpushed commit"], wtCheckResetBack)
    gitCmd(["reset", "-q", "--hard", offOrigin], wtCheckResetBack)

    gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-7-check-nolog", wtCheckNoLog, offOrigin], projDir)
    const noLogGitDir = gitCmd(["rev-parse", "--git-dir"], wtCheckNoLog).trim()
    rmSync(join(noLogGitDir, "logs", "HEAD"), { force: true })

    gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-8-check-dirty", wtCheckDirty, offOrigin], projDir)
    writeFileSync(join(wtCheckDirty, "dirty.txt"), "uncommitted\n")

    gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-1-11oab", wtBuilder, offOrigin], projDir)
    gitCmd(["worktree", "add", "-q", "-b", "ichor/q53-1-abc-check-xyz", wtBadMiddle, offOrigin], projDir)

    const q = c.store.save("quest", {
      id: c.store.newId(), n: 53, project: p.id, title: "Readonly rule 4 exception", goal: "Remove untouched readonly worktrees",
      state: "delivered", round: 1, at: Date.now() - 10_000, ended: Date.now(), closed: true, cleaned: false,
    })

    const done = await c.waitFor(q.id, x => !!x.cleaned)
    need(done.cleanup?.tries === 1 && done.cleanup.next === undefined, `Expected final cleanup on try 1, got ${JSON.stringify(done.cleanup)}`)

    for (const [label, wtPath] of [
      ["plan", wtPlan],
      ["judge", wtJudge],
      ["short check", wtCheck],
      ["task check", wtTaskCheck],
      ["check via origin", wtCheckViaOrigin],
    ] as const) {
      need(!existsSync(wtPath), `Untouched ${label} worktree should be removed: ${wtPath}`)
    }

    const kept = done.cleanup.left.filter(x => x.kind === "worktree")
    for (const [label, wtPath, match] of [
      ["check with new commit", wtCheckCommitted, /not on origin/i],
      ["check with unpushed commit in reflog", wtCheckResetBack, /not on origin/i],
      ["check with missing HEAD reflog", wtCheckNoLog, /not on origin/i],
      ["check with uncommitted changes", wtCheckDirty, /uncommitted/i],
      ["builder with commit not on origin", wtBuilder, /not on origin/i],
      ["non-numeric check branch", wtBadMiddle, /not on origin/i],
    ] as const) {
      need(existsSync(wtPath), `${label} worktree must stay on disk: ${wtPath}`)
      const rec = kept.find(x => x.path === wtPath)
      need(rec && rec.final === true && match.test(rec.why),
        `${label} worktree must be named in cleanup.left (${match}), got ${JSON.stringify(kept)}`)
    }
  })

  await scenario("failed check while builder server is off resumes with pushed and parked files", async c => {
    const p = c.project({ push: "alone" })
    let builderThread = "", builderServer = "", t1Build = 0, t1Check = 0
    let sawNewThread = false, sawPushed = false, sawParked = false, sawUnfinishedPrompt = false, sawReason = false
    c.agent(byRole({
      leader: json({
        summary: "Write pushed.txt, parked.txt and extra.txt.",
        hard: 1,
        tasks: [
          { n: 1, title: "Write feature", brief: "Create pushed.txt with v2 and keep parked.txt", role: "builder", done_means: "pushed.txt says pushed-v2 and parked.txt is kept", files: ["pushed.txt", "parked.txt"], after: [] },
          { n: 2, title: "Write extra", brief: "Create extra.txt", role: "builder", done_means: "extra.txt exists", files: ["extra.txt"], after: [1] },
        ],
        tests: ["pushed.txt says pushed-v2 and parked.txt exists"],
        ask: false,
      }),
      builder: t => {
        if (t.title.includes("Write extra")) {
          t.write("extra.txt", "ok\n")
          t.ship("Push extra.txt")
          return json({ done: true, summary: "Pushed extra.txt", checks: [{ what: "cat extra.txt", passed: true, saw: "ok" }] })
        }
        t1Build++
        if (t1Build === 1) {
          builderThread = t.thread
          t.write("pushed.txt", "pushed-v1\n")
          t.ship("Push pushed.txt v1")
          // Leave an uncommitted file in the worktree to be parked when the server goes off.
          t.write("parked.txt", "parked-wip\n")
          return json({ done: true, summary: "Pushed pushed.txt", checks: [{ what: "cat pushed.txt", passed: true, saw: "pushed-v1" }] })
        }
        sawNewThread = t.thread !== builderThread && t.turn === 1
        sawPushed = existsSync(join(t.worktree, "pushed.txt")) && readFileSync(join(t.worktree, "pushed.txt"), "utf8") === "pushed-v1\n"
        sawParked = existsSync(join(t.worktree, "parked.txt")) && readFileSync(join(t.worktree, "parked.txt"), "utf8") === "parked-wip\n"
        sawUnfinishedPrompt = /unfinished work/i.test(t.message) && t.message.includes("-parked")
        sawReason = t.message.includes("pushed.txt needs v2")
        t.write("pushed.txt", "pushed-v2\n")
        t.ship("Fix pushed.txt to v2 keeping parked.txt")
        return json({ done: true, summary: "Fixed pushed.txt and kept parked.txt", checks: [{ what: "cat pushed.txt", passed: true, saw: "pushed-v2" }] })
      },
      check: async t => {
        if (t.title.includes("[T2][CHECK]")) return passCheck
        t1Check++
        if (t1Check === 1) {
          const builderRun = c.tasks(q.id).find(x => x.n === 1)?.run
          need(builderRun, "Expected builder run on task before check fails.")
          builderServer = builderRun.server
          const srv = c.store.get("server", builderServer)!
          const parked = await t3.park(srv, builderRun)
          need(parked.ok, `Parking builder worktree failed: ${parked.why}`)
          // Turn off the builder's server while the check fails.
          c.store.save("server", { ...srv, on: false })
          return json({ passed: false, checks: [{ what: "cat pushed.txt", passed: false, saw: "pushed-v1" }], problems: ["pushed.txt needs v2"] })
        }
        return passCheck
      },
      judge: json({ passed: true, evidence: ["pushed.txt says pushed-v2 and parked.txt is present"], problems: [] }),
    }))
    const q = c.post(p, { title: "Check fail with server off", goal: "pushed.txt says pushed-v2 and parked.txt exists" })
    try {
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
      need(done.state === "delivered", "Quest must deliver on surviving server.")
      need(sawNewThread, "Next builder must start in a new thread on a surviving server.")
      need(sawPushed, "Next builder must have the pushed file from the first try.")
      need(sawParked, "Next builder must have the parked file from the first try.")
      need(sawUnfinishedPrompt, "Next builder must be told of the unfinished work from the earlier try.")
      need(sawReason, "Next builder must receive the failed check's reason.")
      need(c.mainFile(p, "pushed.txt") === "pushed-v2\n" && c.mainFile(p, "parked.txt") === "parked-wip\n", "Both pushed and parked files must land on main.")
    } finally {
      if (builderServer) {
        const srv = c.store.get("server", builderServer)
        if (srv) {
          c.store.save("server", { ...srv, on: true })
          c.store.show("server", { ...srv, on: true, load: freshLoad() })
        }
      }
    }
  })

  await scenario("repair task failing twice includes the judge's problem in replan prompt", async c => {
    const p = c.project({ push: "alone" })
    let replanSawJudgeProblem = false, replanSawDoneMeans = false, replanSawReasons = false
    c.agent(byRole({
      leader: [
        json({
          summary: "Create app.txt.",
          hard: 1,
          tasks: [{ n: 1, title: "Write app", brief: "Create app.txt", role: "builder", done_means: "app.txt exists", files: ["app.txt"], after: [] }],
          tests: ["app.txt exists with header"],
          ask: false,
        }),
        t => {
          replanSawJudgeProblem = t.message.includes("Missing header line in app.txt")
          replanSawDoneMeans = t.message.includes("Each of these is fixed and the checks pass.")
          replanSawReasons = t.message.includes("repair try 1 failed") && t.message.includes("repair try 2 failed")
          return json({
            summary: "Add the missing header line to app.txt.",
            hard: 1,
            tasks: [{ n: 3, title: "Add header", brief: "Prepend HEADER line to app.txt", role: "builder", done_means: "app.txt starts with HEADER", files: ["app.txt"], after: [1] }],
            tests: ["app.txt starts with HEADER"],
            ask: false,
          })
        },
      ],
      builder: t => {
        if (t.title.includes("Write app")) {
          t.write("app.txt", "body\n")
          t.ship("Create app.txt")
          return json({ done: true, summary: "Created app.txt", checks: [{ what: "cat app.txt", passed: true, saw: "body" }] })
        }
        t.write("app.txt", `HEADER\n${readFileSync(join(t.worktree, "app.txt"), "utf8")}`)
        t.ship("Add header to app.txt")
        return json({ done: true, summary: "Added HEADER to app.txt", checks: [{ what: "head -n 1 app.txt", passed: true, saw: "HEADER" }] })
      },
      repair: [
        json({ done: false, summary: "repair try 1 failed", checks: [] }),
        json({ done: false, summary: "repair try 2 failed", checks: [] }),
      ],
      check: passCheck,
      judge: [
        json({ passed: false, evidence: ["app.txt has no header line"], problems: ["Missing header line in app.txt"] }),
        json({ passed: true, evidence: ["app.txt starts with HEADER"], problems: [] }),
      ],
    }))
    const q = c.post(p, { title: "Replan failed repair", goal: "app.txt starts with HEADER" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(done.state === "delivered", "Quest must deliver after replanning the failed repair.")
    need(replanSawJudgeProblem, "Replan prompt must include the Judge's problem from the failed repair task's brief.")
    need(replanSawDoneMeans, "Replan prompt must include done_means of the failed repair task.")
    need(replanSawReasons, "Replan prompt must include both failure reasons of the repair task.")
    need(c.mainFile(p, "app.txt") === "HEADER\nbody\n", "Repaired app.txt with HEADER must be on main.")
  })

  await scenario("conflicts with faster quests are no judge rounds", async c => {
    const p = c.project({ push: "alone" }, { "note.txt": "start\n" })
    let others = 0
    // Somebody else changes the same line on main while the check runs.
    const other = () => {
      if (others >= 4) return
      const dir = `${root}/repos/other-${++others}-${Date.now()}`
      gitCmd(["clone", "-q", p.url, dir])
      writeFileSync(join(dir, "note.txt"), `other ${others}\n`)
      gitCmd(["commit", "-qam", `Other ${others}`], dir)
      gitCmd(["push", "-q", "origin", "main"], dir)
      rmSync(dir, { recursive: true, force: true })
    }
    c.agent(byRole({
      leader: json({ summary: "Change note.txt.", hard: 1, tasks: [{ n: 1, title: "Write note.txt", brief: "Write ours", role: "builder", done_means: "note.txt says ours", files: ["note.txt"], after: [] }], tests: ["note.txt says ours"], ask: false }),
      builder: t => {
        t.write("note.txt", "ours\n")
        t.ship("Write note.txt")
        other()
        return json({ done: true, summary: "Wrote note.txt", checks: [{ what: "cat note.txt", passed: true, saw: "ours" }] })
      },
      check: passCheck,
      repair: t => {
        need(t.message.includes("no longer merges"), "The repair must be told that it is about a merge.")
        t.git("fetch", "-q", "origin")
        t.git("merge", "-q", "-X", "ours", "-m", "Merge main", "origin/main")
        t.write("note.txt", "ours\n")
        t.git("push", "-q", "origin", `HEAD:refs/heads/${t.branch}`)
        other()
        return json({ done: true, summary: "Merged main", checks: [{ what: "cat note.txt", passed: true, saw: "ours" }] })
      },
      judge: json({ passed: true, evidence: ["note.txt says ours"], problems: [] }),
    }))
    const q = c.post(p, { title: "Write note", goal: "note.txt says ours" })
    const done = await c.waitFor(q.id, x => (x.state === "delivered" && !!x.cleaned) || x.state === "stuck", 60_000)
    need(done.state === "delivered", `It must be delivered, but is ${done.state}: ${done.why}`)
    need(done.merges === 4 && done.round === 1, `Expected 4 merges in round 1, saw ${done.merges} in round ${done.round}.`)
    need(c.mainFile(p, "note.txt") === "ours\n", "The result of the quest must be on main.")
    need((done.events ?? []).filter(e => e.what === "back" && e.cause === "merge").length === 4, "Merge send-backs must emit back events with cause='merge'.")
    const pastMerge = assertPartsAddUp(done, c.tasks(q.id))
    need(pastMerge.merges === 4 && pastMerge.again.filter(a => a.cause === "merge").length === 4, "past() must count all 4 merge conflicts.")
  })

  await scenario("unrelated commit on main while Judge works records merge retry without using a round", async c => {
    const p = c.project({ push: "alone" }, { "base.txt": "base\n" })
    let judgeRuns = 0
    let shortChecks = 0
    let shortCheckSawUnrelated = false
    const pushUnrelatedToMain = () => {
      const dir = `${root}/repos/unrelated-${Date.now()}`
      gitCmd(["clone", "-q", p.url, dir])
      writeFileSync(join(dir, "unrelated.txt"), "from another commit\n")
      gitCmd(["add", "unrelated.txt"], dir)
      gitCmd(["commit", "-q", "-m", "Unrelated change on main"], dir)
      gitCmd(["push", "-q", "origin", "main"], dir)
      rmSync(dir, { recursive: true, force: true })
    }
    c.agent(byRole({
      leader: json({
        summary: "Add feature.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write feature.txt", brief: "Create feature.txt", role: "builder", done_means: "feature.txt says ready", files: ["feature.txt"], after: [] }],
        tests: ["feature.txt says ready"],
        ask: false,
      }),
      builder: t => {
        t.write("feature.txt", "ready\n")
        t.ship("Add feature.txt")
        return json({ done: true, summary: "Created feature.txt", checks: [{ what: "cat feature.txt", passed: true, saw: "ready" }] })
      },
      check: t => {
        if (!t.title.includes("[T")) {
          shortChecks++
          shortCheckSawUnrelated = existsSync(join(t.worktree, "unrelated.txt"))
        }
        return passCheck
      },
      judge: () => {
        judgeRuns++
        if (judgeRuns === 1) pushUnrelatedToMain()
        return json({ passed: true, evidence: ["feature.txt says ready"], problems: [] })
      },
    }))
    const q = c.post(p, { title: "Feature while main moves", goal: "feature.txt says ready" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(judgeRuns === 1 && shortChecks === 1, `Expected 1 Judge and 1 short check after main moved on, saw judge=${judgeRuns} short=${shortChecks}.`)
    need(shortCheckSawUnrelated, "Short check must see the unrelated commit merged from main.")
    need(done.round === 1, `Short check after main moved on must not use a round, saw round ${done.round}.`)
    need(c.mainFile(p, "feature.txt") === "ready\n" && c.mainFile(p, "unrelated.txt") === "from another commit\n", "Both feature.txt and unrelated.txt must be on main.")
    const movedEvs = (done.events ?? []).filter(e => e.what === "again" && e.who === "judge" && e.cause === "merge")
    need(movedEvs.length === 1 && movedEvs[0]!.why?.includes("main moved on"), `Expected 1 judge merge again event, got ${JSON.stringify(done.events)}.`)
    const tasks = c.tasks(q.id)
    const pMoved = assertPartsAddUp(done, tasks)
    need(pMoved.rounds === 1, `Expected past().rounds === 1, got ${pMoved.rounds}.`)
    need(pMoved.merges === 1, `Expected past().merges === 1, got ${pMoved.merges}.`)
    need(pMoved.again.length === 1 && pMoved.again[0]!.who === "judge" && pMoved.again[0]!.cause === "merge", `Expected past().again to record judge merge retry, got ${JSON.stringify(pMoved.again)}.`)
    need(pMoved.runs.filter(r => r.who === "judge").length === 2, `Expected 2 judge/short-check runs in past().runs, got ${JSON.stringify(pMoved.runs)}.`)
    const h = historyMod.history([done], tasks, p.id)
    need(h.reasons.length === 1 && h.reasons[0]!.cause === "merge" && h.reasons[0]!.count === 1, `Expected merge reason count 1, got ${JSON.stringify(h.reasons)}.`)
    need(h.last?.again === 1 && h.last?.merges === 1 && h.last?.byCause.merge === 1, `Expected history().last to count moved-on retry, got ${JSON.stringify(h.last)}.`)
  })

  await scenario("history records room wait, unreadable builder answer and task merge conflict", async c => {
    const p = c.project({ push: "alone" }, { "shared.txt": "base\n" })
    let t1Try = 0, t2Try = 0
    let questId = ""

    // Make all servers full so the quest waits for room first.
    fullServers = true
    for (const id of SERVERS) {
      const s = c.store.get("server", id)
      if (s) c.store.show("server", { ...s, load: freshLoad() })
    }

    c.agent(byRole({
      leader: json({
        summary: "Edit shared.txt in two parallel tasks.",
        hard: 1,
        tasks: [
          { n: 1, title: "Task one", brief: "Write line one", role: "builder", done_means: "shared.txt has one", files: [], after: [] },
          { n: 2, title: "Task two", brief: "Write line two", role: "builder", done_means: "shared.txt has one and two", files: [], after: [] },
        ],
        tests: ["shared.txt has both lines"],
        ask: false,
      }),
      builder: async t => {
        if (t.title.includes("Task one")) {
          t1Try++
          if (t1Try === 1) return "Sorry, I forgot to include any JSON block."
          t.write("shared.txt", "one\n")
          t.ship("Task one change")
          return json({ done: true, summary: "Wrote one", checks: [{ what: "cat shared.txt", passed: true, saw: "one" }] })
        }
        t2Try++
        if (t2Try === 1) {
          // Hold Task 2 until Task 1 is merged & done on the quest branch so Task 2 deterministically conflicts on mergeAndFinish.
          for (const end = Date.now() + 20_000; Date.now() < end; await Bun.sleep(30)) {
            if (questId && c.tasks(questId).find(x => x.n === 1)?.state === "done") break
          }
          t.write("shared.txt", "two-conflict\n")
          t.ship("Task two conflicting change")
          return json({ done: true, summary: "Wrote two", checks: [{ what: "cat shared.txt", passed: true, saw: "two-conflict" }] })
        }
        t.git("fetch", "-q", "origin")
        const qDoc = c.store.get("quest", questId)!
        try { t.git("merge", "-q", "--no-edit", `origin/ichor/q${qDoc.n}`) } catch {}
        t.write("shared.txt", "one\ntwo\n")
        t.ship("Task two merged cleanly")
        return json({ done: true, summary: "Appended two", checks: [{ what: "cat shared.txt", passed: true, saw: "one two" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["shared.txt has one and two"], problems: [] }),
    }))

    const q = c.post(p, { title: "Room wait, answer and merge", goal: "shared.txt has one and two" })
    questId = q.id
    const waitingRoom = await c.waitFor(q.id, x => x.state === "planning" && !!x.events?.some(e => e.what === "waits" && e.cause === "room"))
    need(waitingRoom.why?.includes("All servers are full"), `Expected room wait why, got: ${waitingRoom.why}`)

    // Repeated ticks while waiting for room must not write duplicate waits events.
    let extraSaves = 0
    const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.id === q.id) extraSaves++ })
    for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(25) }
    off()
    need(extraSaves === 0, `Expected 0 extra saves while waiting for room, saw ${extraSaves}.`)

    // Free server room and let the quest run to delivery.
    fullServers = false
    for (const id of SERVERS) {
      const s = c.store.get("server", id)
      if (s) c.store.show("server", { ...s, load: freshLoad() })
    }

    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(c.mainFile(p, "shared.txt") === "one\ntwo\n", `Unexpected shared.txt: ${c.mainFile(p, "shared.txt")}`)
    const roomWaits = (done.events ?? []).filter(e => e.what === "waits" && e.cause === "room")
    need(roomWaits.length === 1 && done.events?.some(e => e.what === "on"), `Expected 1 waits(room) and on, got ${JSON.stringify(done.events?.filter(e => e.what === "waits" || e.what === "on"))}.`)
    need(done.events?.some(e => e.what === "again" && e.n === 1 && e.cause === "answer"), "Unreadable builder answer must emit again with cause='answer'.")
    need(done.events?.some(e => e.what === "again" && e.n === 2 && e.cause === "merge" && e.from === "task"), "Task merge conflict must emit again with cause='merge' and from='task'.")
    const pastAll = assertPartsAddUp(done, c.tasks(q.id))
    need(pastAll.parts.room > 0, `Expected positive room wait time, got ${pastAll.parts.room}.`)
    need(pastAll.again.some(a => a.cause === "answer") && pastAll.again.some(a => a.cause === "merge"), "past().again must contain answer and merge.")
    const report = historyMod.tell(historyMod.history([done], c.tasks(q.id), p.id))
    need(report.includes(historyMod.partWords.room) && report.includes(historyMod.causeWords.answer) && report.includes(historyMod.causeWords.merge), `Unexpected tell() report:\n${report}`)
  })

  await scenario("nightly improve reads history, undoes memory, applies model on Do it, and drops refused suggestions", async c => {
    const altParty = "claudeAgent/claude-sonnet-5-5:medium"
    const p = c.project({ push: "alone", allowed: { party: [altParty] } })
    let checkCall = 0
    let carePrompt1 = ""
    let carePrompt2 = ""
    let careCall = 0
    let leaderId = ""

    c.agent(byRole({
      leader: [
        json({
          summary: "Write one.txt and extra.txt.",
          hard: 1,
          tasks: [
            { n: 1, title: "Write one", brief: "Create one.txt", role: "builder", done_means: "one.txt says ok", files: ["one.txt"], after: [] },
            { n: 2, title: "Write extra", brief: "Create extra.txt", role: "builder", done_means: "extra.txt says ok", files: ["extra.txt"], after: [1] },
          ],
          tests: ["one.txt says ok"],
          ask: false,
        }),
        json({
          summary: "Write two.txt.",
          hard: 1,
          tasks: [{ n: 1, title: "Write two", brief: "Create two.txt", role: "builder", done_means: "two.txt says ok", files: ["two.txt"], after: [] }],
          tests: ["two.txt says ok"],
          ask: false,
        }),
      ],
      builder: t => {
        const file = t.title.includes("two") ? "two.txt" : t.title.includes("extra") ? "extra.txt" : "one.txt"
        const val = t.turn === 1 && file === "one.txt" ? "bad" : "ok"
        t.write(file, `${val}\n`)
        t.ship(`Write ${file} (${val})`)
        return json({ done: true, summary: `Wrote ${file} (${val})`, checks: [{ what: `cat ${file}`, passed: true, saw: val }] })
      },
      check: t => {
        if (t.title.includes("[T2][CHECK]")) return passCheck
        checkCall++
        if (checkCall === 1) return json({ passed: false, checks: [], problems: ["one.txt said bad instead of ok"] })
        return passCheck
      },
      judge: json({ passed: true, evidence: ["File says ok"], problems: [] }),
      care: t => {
        careCall++
        if (careCall === 1) {
          carePrompt1 = t.message
          return json({
            changes: [
              { kind: "memory", leader: leaders.tag(leaderId), text: "Verify file contents match done_means before shipping", why: "Q1 failed check once" },
              { kind: "model", tier: "party", model: altParty, why: "Q1 needed a second try on party" },
              { kind: "servers", rule: "only", servers: ["alpha"], why: "Prefer alpha after Q1" },
            ],
          })
        }
        carePrompt2 = t.message
        // Propose the refused servers rule again: Ichor must drop it.
        return json({
          changes: [
            { kind: "servers", rule: "only", servers: ["alpha"], why: "Retrying refused server rule" },
          ],
        })
      },
    }))

    // Run quest 1 (with 1 failed check so history records a Real fault retry).
    const q1 = c.post(p, { title: "First quest", goal: "one.txt says ok" })
    const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
    leaderId = done1.hero!
    need(!!leaderId, "Quest 1 must have a Leader.")
    const beforeMemCount = c.store.get("leader", leaderId)!.memory.length

    // Run improve #1 and verify prompt, memory+Undo, model suggestion, and servers refusal.
    const run1 = careMod.begin(c.store.get("project", p.id)!, "improve")
    const r1 = await run1.done
    need(r1 && r1.state === "done", `Expected improve #1 to succeed, got ${r1?.state}: ${r1?.why}`)
    need(carePrompt1.includes(`Q${done1.n}`) && carePrompt1.includes(historyMod.causeWords.fault) && carePrompt1.includes(altParty), `Improve prompt #1 missing numbers or models:\n${carePrompt1}`)
    need(carePrompt1.length < 30_000, `Improve prompt #1 too long: ${carePrompt1.length}`)

    // Leader memory changed and taken back with Undo.
    const heroAfter1 = c.store.get("leader", leaderId)!
    need(heroAfter1.memory.length === beforeMemCount + 1 && heroAfter1.memory.some(m => m.text.includes("Verify file contents")), "Improve must add Leader memory.")
    careMod.undo(r1.id)
    const heroUndone = c.store.get("leader", leaderId)!
    need(heroUndone.memory.length === beforeMemCount, "Undo must take back Leader memory.")

    // Model & servers suggestions change nothing until 'Do it'.
    const modelCard = c.store.get("message", `suggest-${r1.id}-1`)
    const serverCard = c.store.get("message", `suggest-${r1.id}-2`)
    need(!!modelCard && modelCard.asks === false && modelCard.suggest?.kind === "model" && modelCard.suggest.state === "open", "Model suggestion card missing.")
    need(!!serverCard && serverCard.asks === false && serverCard.suggest?.kind === "servers" && serverCard.suggest.state === "open", "Servers suggestion card missing.")
    need(c.store.get("project", p.id)!.models.party === defaultModels.party, "Model suggestion must not change tier before 'Do it'.")
    need(c.store.get("project", p.id)!.rule === "any", "Servers suggestion must not change rule before 'Do it'.")

    // 'Do it' applies the model change; 'No' declines the servers suggestion.
    const modelDone = suggestMod.answer(modelCard.id, "do")
    need(modelDone.suggest?.state === "done" && c.store.get("project", p.id)!.models.party === altParty, "Model must update after 'Do it'.")
    const serverNo = suggestMod.answer(serverCard.id, "no")
    need(serverNo.suggest?.state === "no" && c.store.get("project", p.id)!.rule === "any", "Servers must stay unchanged after 'No'.")

    // Nothing new since last run -> improve does not start an agent.
    need(careMod.nothing(c.store.get("project", p.id)!, "improve") !== undefined, "Improve must not start when no quest ended since last run.")

    // Run quest 2 so improve #2 has new data.
    const q2 = c.post(c.store.get("project", p.id)!, { title: "Second quest", goal: "two.txt says ok" })
    await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)

    // Run improve #2: prompt lists refused & undone items, and the refused server rule does not come back.
    const beforeSuggestCount = c.store.all("message").filter(m => m.project === p.id && m.suggest).length
    const run2 = careMod.begin(c.store.get("project", p.id)!, "improve")
    const r2 = await run2.done
    need(r2 && r2.state === "done", `Expected improve #2 to succeed, got ${r2?.state}: ${r2?.why}`)
    need(carePrompt2.includes("[refused]") && carePrompt2.includes("[taken back]"), `Improve prompt #2 must list refused and taken-back items:\n${carePrompt2}`)
    const afterSuggestCount = c.store.all("message").filter(m => m.project === p.id && m.suggest).length
    need(afterSuggestCount === beforeSuggestCount, "Refused suggestion must not come back in the next improve run.")
    need(c.store.get("project", p.id)!.rule === "any", "Servers rule must still be unchanged.")
  })

  await scenario("push, done and asking-God messages say what was built and never plan.summary", async c => {
    const asker = c.project({ name: "Asker" })
    const p = c.project({ name: "Worker", push: "ask" })

    // 1) Judge provides explicit built text.
    const judgeBuilt = "Added widget.txt with verified output."
    const planSummary1 = "PLAN_SUMMARY_ONE_MUST_NOT_APPEAR"
    c.agent(byRole({
      leader: json({
        summary: planSummary1,
        hard: 1,
        tasks: [{ n: 1, title: "Write widget", brief: "Create widget.txt", role: "builder", done_means: "widget.txt exists", files: ["widget.txt"], after: [] }],
        tests: ["widget.txt exists"],
        ask: false,
      }),
      builder: t => {
        t.write("widget.txt", "widget\n")
        t.ship("Add widget.txt")
        return json({ done: true, summary: "Builder wrote widget.txt. Extra detail.", checks: [{ what: "cat widget.txt", passed: true, saw: "widget" }] })
      },
      check: passCheck,
      judge: json({ passed: true, built: judgeBuilt, evidence: ["widget.txt exists"], problems: [] }),
    }))

    const q1 = c.post(p, { title: "Ship widget", goal: "widget.txt exists on main", by: asker.id })
    const waitPush1 = await c.waitFor(q1.id, x => x.state === "push?")
    const pushMsg1 = c.store.all("message").find(m => m.id.startsWith(`push-${q1.id}-`))
    need(pushMsg1, "Expected a 'push' chat message for q1.")
    const expectedPush1 = `Quest ${q1.n}: ${q1.title} — ${statusMod.line(statusMod.say(waitPush1, c.tasks(q1.id), { ask: true, live: false }))}`
    need(pushMsg1.text.startsWith(expectedPush1) && pushMsg1.text.includes(judgeBuilt),
      `Expected 'push' message to hold status sentence and judge built, got: ${pushMsg1.text}`)
    need(!pushMsg1.text.includes(planSummary1), `'push' message must not contain plan.summary: ${pushMsg1.text}`)

    c.act(waitPush1, "push")
    await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
    const doneMsg1 = c.store.all("message").find(m => m.id.startsWith(`done-${q1.id}-`))
    need(doneMsg1, "Expected a 'done' chat message for q1.")
    need(doneMsg1.text.startsWith(`Quest ${q1.n} is delivered: ${judgeBuilt}`) && doneMsg1.text.split("\n").length === 2,
      `Expected 'done' message to hold two lines starting with judge built, got: ${doneMsg1.text}`)
    need(!doneMsg1.text.includes(planSummary1), `'done' message must not contain plan.summary: ${doneMsg1.text}`)

    const toldMsg1 = c.store.get("message", `told-${q1.id}`)
    need(toldMsg1 && toldMsg1.project === asker.id, "Expected delivery message to asking God for q1.")
    need(toldMsg1.text.includes(judgeBuilt) && !toldMsg1.text.includes(planSummary1),
      `Expected asking-God message to hold judge built without plan.summary, got: ${toldMsg1.text}`)

    // 2) Judge omits built: falls back to the first sentence of done non-scout task summaries (in a room).
    const planSummary2 = "PLAN_SUMMARY_TWO_MUST_NOT_APPEAR"
    c.agent(byRole({
      leader: json({
        summary: planSummary2,
        hard: 1,
        tasks: [
          { n: 1, title: "Scout files", brief: "Inspect repo", role: "scout", done_means: "Repo inspected", files: [], after: [] },
          { n: 2, title: "Write fallback", brief: "Create fallback.txt", role: "builder", done_means: "fallback.txt exists", files: ["fallback.txt"], after: [1] },
        ],
        tests: ["fallback.txt exists"],
        ask: false,
      }),
      scout: json({ done: true, summary: "Scout inspected the repo. Should stay out of built." }),
      builder: t => {
        t.write("fallback.txt", "ok\n")
        t.ship("Add fallback.txt")
        return json({ done: true, summary: "Created fallback.txt cleanly. Second sentence stays out.", checks: [{ what: "cat fallback.txt", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["fallback.txt exists"], problems: [] }),
    }))

    const q2 = c.post(p, { title: "Fallback built", goal: "fallback.txt exists on main", by: asker.id, room: "room-built" })
    const waitPush2 = await c.waitFor(q2.id, x => x.state === "push?")
    const fallbackBuilt = "Created fallback.txt cleanly."
    const pushMsg2 = c.store.all("message").find(m => m.id.startsWith(`push-${q2.id}-`))
    need(pushMsg2 && pushMsg2.room === "room-built", "Expected a room 'push' chat message for q2.")
    const expectedPush2 = `Quest ${q2.n}: ${q2.title} — ${statusMod.line(statusMod.say(waitPush2, c.tasks(q2.id), { guest: true, ask: true, live: false }))}`
    need(pushMsg2.text.startsWith(expectedPush2) && pushMsg2.text.includes(fallbackBuilt),
      `Expected fallback room 'push' message to hold guest status sentence and task first sentence, got: ${pushMsg2.text}`)
    need(!pushMsg2.text.includes("Check the proof") && !pushMsg2.text.includes("your push"),
      `Room 'push' message must use guest wording, got: ${pushMsg2.text}`)
    need(!pushMsg2.text.includes(planSummary2) && !pushMsg2.text.includes("Second sentence") && !pushMsg2.text.includes("Scout inspected"),
      `Fallback 'push' message leaked plan, scout, or second sentence: ${pushMsg2.text}`)

    c.act(waitPush2, "push")
    await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
    const doneMsg2 = c.store.all("message").find(m => m.id.startsWith(`done-${q2.id}-`))
    need(doneMsg2 && doneMsg2.room === "room-built", "Expected a room 'done' chat message for q2.")
    need(doneMsg2.text.startsWith(`Quest ${q2.n} is delivered: ${fallbackBuilt}`) && doneMsg2.text.split("\n").length === 2,
      `Expected fallback 'done' message to hold two lines starting with task first sentence, got: ${doneMsg2.text}`)
    need(!doneMsg2.text.includes(planSummary2) && !doneMsg2.text.includes("Second sentence") && !doneMsg2.text.includes("Scout inspected"),
      `Fallback 'done' message leaked plan, scout, or second sentence: ${doneMsg2.text}`)

    const toldMsg2 = c.store.get("message", `told-${q2.id}`)
    need(toldMsg2 && toldMsg2.project === asker.id, "Expected delivery message to asking God for q2.")
    need(toldMsg2.text.includes(fallbackBuilt) && !toldMsg2.text.includes(planSummary2) && !toldMsg2.text.includes("Second sentence") && !toldMsg2.text.includes("Scout inspected"),
      `Fallback asking-God message wrong: ${toldMsg2.text}`)
  })

  await scenario("God prompts show built for delivered, push? and going quests, and plan.summary only for asking", async c => {
    const p = c.project({ name: "GodBuilt", push: "alone", live: "https://live.example.invalid/version" })
    c.probe.running = async () => ({ commit: "0000000" })
    const now = Date.now()
    const plan = (summary: string) => ({ summary, tests: [], risks: [], assumed: [] })
    c.store.save("quest", { id: c.store.newId(), n: 1, project: p.id, title: "Button", goal: "Add red button", state: "delivered", round: 1, at: now, ended: now, closed: true, cleaned: true, built: "Added the red button to the header.", plan: plan("PLAN_DELIVERED_MUST_NOT_APPEAR") })
    c.store.save("quest", { id: c.store.newId(), n: 2, project: p.id, title: "Legacy", goal: "Delivered earlier", state: "delivered", round: 1, at: now, ended: now, closed: true, cleaned: true, plan: plan("PLAN_LEGACY_MUST_NOT_APPEAR") })
    c.store.save("quest", { id: c.store.newId(), n: 3, project: p.id, title: "Ready", goal: "Wait for push", state: "push?", round: 1, at: now, built: "Built the push-ready export.", plan: plan("PLAN_PUSH_MUST_NOT_APPEAR") })
    c.store.save("quest", { id: c.store.newId(), n: 4, project: p.id, title: "Deploying", goal: "Go live", state: "going", round: 1, at: now, pushed: now, commit: c.mainCommit(p), built: "Built the live banner.", plan: plan("PLAN_GOING_MUST_NOT_APPEAR") })
    c.store.save("quest", { id: c.store.newId(), n: 5, project: p.id, title: "Proposal", goal: "Wait for go", state: "asking", round: 1, at: now, plan: plan("Plan for the asking quest.") })
    c.store.save("quest", { id: c.store.newId(), n: 6, project: p.id, title: "Ready old", goal: "Wait for push without built", state: "push?", round: 1, at: now, plan: plan("PLAN_PUSH_OLD_MUST_NOT_APPEAR") })

    const seen: { thread: string; turn: number; message: string }[] = []
    c.agent(byRole({
      god: [
        t => {
          seen.push({ thread: t.thread, turn: t.turn, message: t.message })
          const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
          return json({ reply: "Turn 1 answer.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [] })
        },
        t => {
          seen.push({ thread: t.thread, turn: t.turn, message: t.message })
          const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
          return json({ reply: "Turn 2 answer.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [] })
        },
      ],
    }))

    const note1 = god.wish(p, { text: "What was built in quest 1?" })
    await c.waitUntil("first God turn finishes", () => {
      const m = c.store.get("message", note1.id)
      const proj = c.store.get("project", p.id)
      return m?.note === "done" && !!proj?.god?.ended
    })

    const note2 = god.wish(p, { text: "And what else is on the board?" })
    await c.waitUntil("second God turn finishes", () => {
      const m = c.store.get("message", note2.id)
      const proj = c.store.get("project", p.id)
      return m?.note === "done" && !!proj?.god?.ended && seen.length === 2
    })

    need(seen.length === 2, `Expected 2 God turns, saw ${seen.length}.`)
    const [first, second] = seen
    need(first!.turn === 1 && first!.message.includes('Workspace "GodBuilt"'), `Expected first turn to use prompts.god, got: ${first!.message.slice(0, 200)}`)
    need(second!.thread === first!.thread && second!.turn === 2 && second!.message.startsWith("New notes, and the state now."),
      `Expected second turn to reuse thread via prompts.godOn, got thread=${second!.thread} turn=${second!.turn} head=${second!.message.slice(0, 120)}`)

    for (const [label, msg] of [["prompts.god", first!.message], ["prompts.godOn", second!.message]] as const) {
      need(msg.includes("\n1. Button: delivered (This quest is live.) — Added the red button to the header.\n"), `${label}: delivered quest must show status sentence and built.\n${msg}`)
      need(!msg.includes("PLAN_DELIVERED_MUST_NOT_APPEAR"), `${label}: delivered quest must not show plan.summary.\n${msg}`)
      need(msg.includes("\n2. Legacy: delivered (This quest is live.)\n"), `${label}: delivered quest without built must show status sentence and no plan text.\n${msg}`)
      need(!msg.includes("PLAN_LEGACY_MUST_NOT_APPEAR"), `${label}: legacy delivered quest must not show plan.summary.\n${msg}`)
      need(msg.includes("\n3. Ready: push? (The Judge passed this quest and it is ready. Check the proof and press Put it live.) — Built the push-ready export.\n"), `${label}: push? quest must show status sentence and built.\n${msg}`)
      need(!msg.includes("PLAN_PUSH_MUST_NOT_APPEAR"), `${label}: push? quest must not show plan.summary.\n${msg}`)
      need(msg.includes("\n4. Deploying: going (The work is added and the live site is updating. It will be marked delivered once the update is live.) — Built the live banner.\n"), `${label}: going quest must show status sentence and built.\n${msg}`)
      need(!msg.includes("live.example.invalid") && !msg.includes("0000000"), `${label}: going quest must not leak raw why to God.\n${msg}`)
      need(!msg.includes("PLAN_GOING_MUST_NOT_APPEAR"), `${label}: going quest must not show plan.summary.\n${msg}`)
      need(msg.includes("\n5. Proposal: asking (The plan is ready for your review. Read the plan and press Go.) — Plan for the asking quest.\n"), `${label}: asking quest must show status sentence and keep plan.summary.\n${msg}`)
      need(msg.includes("\n6. Ready old: push? (The Judge passed this quest and it is ready. Check the proof and press Put it live.)\n"), `${label}: push? quest without built must show status sentence and no plan text.\n${msg}`)
      need(!msg.includes("PLAN_PUSH_OLD_MUST_NOT_APPEAR"), `${label}: push? quest without built must not show plan.summary.\n${msg}`)
    }

    // Room turn uses guest sentences and never leaks raw why or owner-only wants.
    const room = c.store.save("room", { id: c.store.newId(), name: "Guest Hall", owner: "owner", members: ["guest-1"], gods: [p.id], at: now })
    c.store.save("quest", {
      id: c.store.newId(), n: 7, project: p.id, room: room.id, title: "Room stuck", goal: "Fix room",
      state: "stuck", round: 1, at: now, why: "SECRET_INTERNAL_STACK_TRACE",
      events: [{ at: now, what: "stuck", cause: "error", why: "SECRET_INTERNAL_STACK_TRACE" }],
    })
    let roomMsg = ""
    c.agent(byRole({
      god: t => {
        roomMsg = t.message
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({ reply: "Room answer.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [] })
      },
    }))
    const roomNote = god.wish(c.store.get("project", p.id)!, { text: "Status of quest 7?", room: room.id })
    await c.waitUntil("room God turn finishes", () => c.store.get("message", roomNote.id)?.note === "done" && !!roomMsg)
    need(roomMsg.includes("\n7. Room stuck: stuck (This quest is stuck. It waits until the owner steps in.)\n"), `Room God prompt must use guest sentence.\n${roomMsg}`)
    need(!roomMsg.includes("SECRET_INTERNAL_STACK_TRACE") && !roomMsg.includes("press Try again"), `Room God prompt must not leak raw why or owner actions.\n${roomMsg}`)
  })

  await scenario("tasks sharing a file run one after the other while an unrelated task runs beside them", async c => {
    const p = c.project({ push: "alone" }, { "shared.txt": "start\n", "other.txt": "0\n" })
    let releaseBoth!: () => void
    const bothRunning = new Promise<void>(r => { releaseBoth = r })
    let inFlight = 0, maxInFlight = 0, t2StartedAfterT1Done = false, t2SawT1Change = false
    let leaderPrompt = "", builderPrompt = ""
    let questId = ""

    c.agent(byRole({
      leader: t => {
        leaderPrompt = t.message
        return json({
          summary: "Update shared.txt in two steps and other.txt beside them.",
          hard: 1,
          tasks: [
            { n: 1, title: "Shared part one", plain: "Add the first note to the shared page.", brief: "Append part-1 to shared.txt", role: "builder", done_means: "shared.txt has part-1", files: ["shared.txt"], after: [] },
            { n: 2, title: "Shared part two", plain: "Add the second note to the shared page.", brief: "Append part-2 to shared.txt", role: "builder", done_means: "shared.txt has part-1 and part-2", files: ["shared.txt"], after: [] },
            { n: 3, title: "Other file", plain: "Update the separate file.", brief: "Write done to other.txt", role: "builder", done_means: "other.txt says done", files: ["other.txt"], after: [] },
          ],
          tests: ["shared.txt has both parts and other.txt says done"],
          ask: false,
        })
      },
      builder: async t => {
        if (!builderPrompt) builderPrompt = t.message
        if (t.title.includes("Shared part one")) {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          if (inFlight >= 2) releaseBoth()
          await bothRunning
          t.write("shared.txt", `${readFileSync(join(t.worktree, "shared.txt"), "utf8")}part-1\n`)
          t.ship("Shared part one")
          inFlight--
          return json({ done: true, result: "The first note is now on the shared page.", summary: "Appended part-1", checks: [{ what: "cat shared.txt", passed: true, saw: "part-1" }] })
        }
        if (t.title.includes("Other file")) {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          if (inFlight >= 2) releaseBoth()
          await bothRunning
          t.write("other.txt", "done\n")
          t.ship("Update other.txt")
          inFlight--
          return json({ done: true, result: "The separate file now says done.", summary: "Updated other.txt", checks: [{ what: "cat other.txt", passed: true, saw: "done" }] })
        }
        const t1Doc = c.tasks(questId).find(x => x.n === 1)
        t2StartedAfterT1Done = t1Doc?.state === "done"
        const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
        t2SawT1Change = cur.includes("part-1\n")
        t.write("shared.txt", `${cur}part-2\n`)
        t.ship("Shared part two")
        return json({ done: true, result: "The second note is now on the shared page.", summary: "Appended part-2", checks: [{ what: "cat shared.txt", passed: true, saw: "part-1 part-2" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["shared.txt has part-1 and part-2, other.txt says done"], problems: [] }),
    }))

    const q = c.post(p, { title: "Same file ordering", goal: "shared.txt has both parts and other.txt says done" })
    questId = q.id
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(leaderPrompt.includes("one after the other") && leaderPrompt.includes('"plain"'), `Leader prompt must explain shared-file ordering and plain:\n${leaderPrompt}`)
    need(builderPrompt.includes('"result"'), `Party prompt must ask for result:\n${builderPrompt}`)
    need(maxInFlight >= 2, `Task 3 (unrelated file) must run beside Task 1 (maxInFlight=${maxInFlight}).`)
    need(t2StartedAfterT1Done, "Task 2 (same file) must begin only after Task 1 is done.")
    need(t2SawT1Change, "Task 2 must start with Task 1's change in shared.txt.")
    const tasks = c.tasks(q.id)
    const [t1, t2, t3Task] = tasks
    need(t1?.files?.includes("shared.txt") && t2?.files?.includes("shared.txt") && t3Task?.files?.includes("other.txt"), `Task files must be saved, got ${JSON.stringify(tasks.map(t => t.files))}`)
    need(t1?.plain === "Add the first note to the shared page." && t1?.result === "The first note is now on the shared page.", `Task 1 plain/result mismatch: ${JSON.stringify(t1)}`)
    need(t2?.after.includes(1) && t2.held?.length === 1 && t2.held[0]!.n === 1 && t2.held[0]!.file === "shared.txt",
      `Task 2 must be held behind Task 1 for shared.txt, got after=${JSON.stringify(t2?.after)} held=${JSON.stringify(t2?.held)}`)
    need(!t1?.held?.length && !t3Task?.held?.length && t3Task?.after.length === 0, `Tasks 1 and 3 must not be held, got ${JSON.stringify(tasks.map(t => ({ n: t.n, after: t.after, held: t.held })))}`)
    need(!(done.events ?? []).some(e => e.what === "again" && e.cause === "merge"), `Must have no merge again event, got ${JSON.stringify(done.events?.filter(e => e.what === "again"))}`)
    need(c.mainFile(p, "shared.txt") === "start\npart-1\npart-2\n" && c.mainFile(p, "other.txt") === "done\n", "All edits must be on main.")
  })

  await scenario("same-file ordering handles folders, existing waits, scouts, replans, and crossed waits without circles", async c => {
    // 1. Direct readTasks() checks: folder covers file, existing direct & transitive waits get nothing more, scouts & missing files skipped, replan ignores done tasks.
    const folderTasks = quests.readTasks([
      { n: 1, title: "Touch folder", brief: "Change dir", files: ["./src/web/"], after: [] },
      { n: 2, title: "Touch file in folder", brief: "Change file", files: ["src/web/app.tsx"], after: [] },
    ])
    need(folderTasks[1]!.after.includes(1) && folderTasks[1]!.held?.length === 1 && folderTasks[1]!.held[0]!.n === 1 && folderTasks[1]!.held[0]!.file === "src/web/app.tsx",
      `Folder must cover file inside it, got ${JSON.stringify(folderTasks[1])}`)

    const alreadyOrdered = quests.readTasks([
      { n: 1, title: "First", brief: "Edit a.ts", files: ["a.ts"], after: [] },
      { n: 2, title: "Middle", brief: "Edit b.ts", files: ["b.ts"], after: [1] },
      { n: 3, title: "Third", brief: "Edit a.ts", files: ["a.ts"], after: [2] },
    ])
    need(!alreadyOrdered[1]!.held && !alreadyOrdered[2]!.held && alreadyOrdered[2]!.after.length === 1 && alreadyOrdered[2]!.after[0] === 2,
      `Already-ordered plan must get nothing more, got ${JSON.stringify(alreadyOrdered)}`)

    const scoutAndNoFiles = quests.readTasks([
      { n: 1, title: "Inspect", brief: "Read a.ts", role: "scout", files: ["a.ts"], after: [] },
      { n: 2, title: "Edit", brief: "Change a.ts", role: "builder", files: ["a.ts"], after: [] },
      { n: 3, title: "Unknown A", brief: "No files listed", role: "builder", files: [], after: [] },
      { n: 4, title: "Unknown B", brief: "No files listed", role: "builder", files: [], after: [] },
    ])
    need(scoutAndNoFiles.every(t => t.after.length === 0 && !t.held), `Scouts and tasks without files must not be ordered, got ${JSON.stringify(scoutAndNoFiles)}`)

    const replanTasks = quests.readTasks([
      { n: 1, title: "New A", brief: "Edit shared.ts", files: ["shared.ts"], after: [1] },
      { n: 2, title: "New B", brief: "Edit shared.ts", files: ["shared.ts"], after: [1] },
    ], undefined, { after: 2, done: [1] })
    need(replanTasks[0]!.n === 3 && replanTasks[0]!.after.length === 1 && replanTasks[0]!.after[0] === 1 && !replanTasks[0]!.held,
      `First replan task must only wait on done task 1, got ${JSON.stringify(replanTasks[0])}`)
    need(replanTasks[1]!.n === 4 && replanTasks[1]!.after.includes(1) && replanTasks[1]!.after.includes(3) && replanTasks[1]!.held?.[0]?.n === 3 && replanTasks[1]!.held[0]!.file === "shared.ts",
      `Second replan task must be held behind first replan task, got ${JSON.stringify(replanTasks[1])}`)

    // 2. End-to-end quest with crossed waits AND folder/file overlap: no circle, does not hang, delivers cleanly.
    const p = c.project({ push: "alone" }, { "x.txt": "0\n", "y.txt": "0\n", "dir/sub.txt": "0\n" })
    c.agent(byRole({
      leader: json({
        summary: "Crossed waits and folder overlap.",
        hard: 1,
        tasks: [
          { n: 1, title: "Cross X late", brief: "Append t1 to x.txt", role: "builder", done_means: "x.txt has t1", files: ["x.txt"], after: [4] },
          { n: 2, title: "Cross Y early", brief: "Append t2 to y.txt", role: "builder", done_means: "y.txt has t2", files: ["y.txt"], after: [3] },
          { n: 3, title: "Cross X first", brief: "Append t3 to x.txt", role: "builder", done_means: "x.txt has t3", files: ["x.txt"], after: [] },
          { n: 4, title: "Cross Y late", brief: "Append t4 to y.txt", role: "builder", done_means: "y.txt has t4", files: ["y.txt"], after: [] },
          { n: 5, title: "Folder edit", brief: "Append t5 to dir/sub.txt", role: "builder", done_means: "dir/sub.txt has t5", files: ["dir/"], after: [] },
          { n: 6, title: "Subfile edit", brief: "Append t6 to dir/sub.txt", role: "builder", done_means: "dir/sub.txt has t6", files: ["dir/sub.txt"], after: [] },
        ],
        tests: ["All files have both edits"],
        ask: false,
      }),
      builder: t => {
        const tag = t.title.includes("Cross X late") ? ["x.txt", "t1"]
          : t.title.includes("Cross Y early") ? ["y.txt", "t2"]
          : t.title.includes("Cross X first") ? ["x.txt", "t3"]
          : t.title.includes("Cross Y late") ? ["y.txt", "t4"]
          : t.title.includes("Folder edit") ? ["dir/sub.txt", "t5"]
          : ["dir/sub.txt", "t6"]
        const [file, lineText] = tag as [string, string]
        t.write(file, `${readFileSync(join(t.worktree, file), "utf8")}${lineText}\n`)
        t.ship(`Add ${lineText} to ${file}`)
        return json({ done: true, summary: `Added ${lineText} to ${file}`, checks: [{ what: `cat ${file}`, passed: true, saw: lineText }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["All files updated without conflicts"], problems: [] }),
    }))

    const q = c.post(p, { title: "Crossed waits and folders", goal: "All 6 tasks deliver without deadlock or merge conflicts" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    const tasks = c.tasks(q.id)
    const t6 = tasks.find(t => t.n === 6)
    need(t6?.after.includes(5) && t6.held?.some(h => h.n === 5 && h.file === "dir/sub.txt"), `Task 6 must wait behind folder Task 5, got ${JSON.stringify(t6)}`)
    need(!(done.events ?? []).some(e => e.what === "again" && e.cause === "merge"), `Crossed waits quest must have no merge again events, got ${JSON.stringify(done.events?.filter(e => e.what === "again"))}`)
    need(c.mainFile(p, "x.txt") === "0\nt3\nt1\n", `Unexpected x.txt: ${c.mainFile(p, "x.txt")}`)
    need(c.mainFile(p, "y.txt") === "0\nt2\nt4\n", `Unexpected y.txt: ${c.mainFile(p, "y.txt")}`)
    need(c.mainFile(p, "dir/sub.txt") === "0\nt5\nt6\n", `Unexpected dir/sub.txt: ${c.mainFile(p, "dir/sub.txt")}`)
  })

  await scenario("merge conflicts record from task, from quest, and from other", async c => {
    // Part 1: Two tasks of one quest without named files -> mergeAndFinish conflict records from="task".
    const p1 = c.project({ push: "alone" }, { "shared.txt": "base\n" })
    let q1Id = "", t2Turn = 0
    c.agent(byRole({
      leader: json({
        summary: "Two unnamed-file tasks edit shared.txt.",
        hard: 1,
        tasks: [
          { n: 1, title: "Unnamed one", brief: "Edit shared.txt", role: "builder", done_means: "shared.txt has one", files: [], after: [] },
          { n: 2, title: "Unnamed two", brief: "Edit shared.txt", role: "builder", done_means: "shared.txt has one and two", files: [], after: [] },
        ],
        tests: ["shared.txt has one and two"],
        ask: false,
      }),
      builder: async t => {
        if (t.title.includes("Unnamed one")) {
          t.write("shared.txt", "one\n")
          t.ship("Task one")
          return json({ done: true, summary: "Wrote one", checks: [{ what: "cat shared.txt", passed: true, saw: "one" }] })
        }
        t2Turn++
        if (t2Turn === 1) {
          for (const end = Date.now() + 20_000; Date.now() < end; await Bun.sleep(30)) {
            if (q1Id && c.tasks(q1Id).find(x => x.n === 1)?.state === "done") break
          }
          t.write("shared.txt", "two-only\n")
          t.ship("Task two conflict")
          return json({ done: true, summary: "Wrote two", checks: [{ what: "cat shared.txt", passed: true, saw: "two-only" }] })
        }
        t.git("fetch", "-q", "origin")
        const qDoc = c.store.get("quest", q1Id)!
        try { t.git("merge", "-q", "--no-edit", `origin/ichor/q${qDoc.n}`) } catch {}
        t.write("shared.txt", "one\ntwo\n")
        t.ship("Merged both tasks")
        return json({ done: true, summary: "Merged both", checks: [{ what: "cat shared.txt", passed: true, saw: "one two" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["shared.txt has one and two"], problems: [] }),
    }))
    const q1 = c.post(p1, { title: "Task conflict from", goal: "shared.txt has one and two" })
    q1Id = q1.id
    const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    const taskConflictEv = (done1.events ?? []).find(e => e.what === "again" && e.n === 2 && e.cause === "merge")
    need(taskConflictEv?.from === "task", `Expected task merge conflict to have from="task", got ${JSON.stringify(taskConflictEv)}`)
    const past1 = assertPartsAddUp(done1, c.tasks(q1.id))
    need(past1.again.some(a => a.cause === "merge" && a.from === "task"), `past().again must carry from="task", got ${JSON.stringify(past1.again)}`)

    // Part 2: Conflict with another quest delivered while this one is open -> from="quest" (in mergeAndFinish AND in earlyMerge/back).
    const p2 = c.project({ push: "alone" }, { "shared.txt": "base\n" })
    let releaseA!: () => void, releaseB!: () => void
    const bStarted = new Promise<void>(r => { releaseA = r })
    const bCanShip = new Promise<void>(r => { releaseB = r })
    let qBNum = 0

    c.agent(byRole({
      leader: t => {
        const isA = t.message.includes("FromQuest A")
        return json({
          summary: isA ? "A updates shared.txt." : "B updates shared.txt.",
          hard: 1,
          tasks: [{ n: 1, title: isA ? "A edit" : "B edit", brief: "Update shared.txt", role: "builder", done_means: "shared.txt updated", files: isA ? ["shared.txt", "a1.txt", "a2.txt", "a3.txt"] : ["shared.txt", "b1.txt", "b2.txt", "b3.txt"], after: [] }],
          tests: ["shared.txt has both sides"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("A edit")) {
          await bStarted
          t.write("shared.txt", "from-A\n")
          t.ship("A edit")
          return json({ done: true, summary: "Wrote from-A", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A" }] })
        }
        if (t.turn === 1) {
          releaseA()
          await bCanShip
          t.write("shared.txt", "from-B\n")
          t.ship("B edit")
          return json({ done: true, summary: "Wrote from-B", checks: [{ what: "cat shared.txt", passed: true, saw: "from-B" }] })
        }
        t.git("fetch", "-q", "origin")
        try { t.git("merge", "-q", "--no-edit", `origin/ichor/q${qBNum}`) } catch {}
        t.write("shared.txt", "from-A\nfrom-B\n")
        t.ship("Merge A and B")
        return json({ done: true, summary: "Merged A and B", checks: [{ what: "cat shared.txt", passed: true, saw: "from-A from-B" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["shared.txt has both sides"], problems: [] }),
    }))
    const qA = c.post(p2, { title: "FromQuest A", goal: "FromQuest A writes from-A" })
    const qB = c.post(p2, { title: "FromQuest B", goal: "FromQuest B writes from-B" })
    qBNum = qB.n
    await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    await c.waitUntil("qB branch merged A from main", () => {
      try { return gitCmd(["--git-dir", p2.url, "show", `ichor/q${qB.n}:shared.txt`]).includes("from-A") } catch { return false }
    })
    releaseB()
    const doneB = await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    const questConflictEv = (doneB.events ?? []).find(e => e.what === "again" && e.cause === "merge")
    need(questConflictEv?.from === "quest", `Expected conflict with another quest to have from="quest", got ${JSON.stringify(questConflictEv)}`)
    const pastB = assertPartsAddUp(doneB, c.tasks(qB.id))
    need(pastB.again.some(a => a.cause === "merge" && a.from === "quest"), `past().again must carry from="quest", got ${JSON.stringify(pastB.again)}`)

    // Part 3: External commit on main (no other quest) -> conflict back event records from="other".
    const p3 = c.project({ push: "alone" }, { "shared.txt": "base\n" })
    let pushedExt = false
    c.agent(byRole({
      leader: json({
        summary: "Edit shared.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write shared", brief: "Edit shared.txt", role: "builder", done_means: "shared.txt edited", files: ["shared.txt"], after: [] }],
        tests: ["shared.txt edited"],
        ask: false,
      }),
      builder: t => {
        t.write("shared.txt", "ours\n")
        t.ship("Write ours")
        if (!pushedExt) {
          pushedExt = true
          const dir = `${root}/repos/ext-other-${Date.now()}`
          gitCmd(["clone", "-q", p3.url, dir])
          writeFileSync(join(dir, "shared.txt"), "external\n")
          gitCmd(["commit", "-qam", "External human commit"], dir)
          gitCmd(["push", "-q", "origin", "main"], dir)
          rmSync(dir, { recursive: true, force: true })
        }
        return json({ done: true, summary: "Wrote ours", checks: [{ what: "cat shared.txt", passed: true, saw: "ours" }] })
      },
      check: passCheck,
      repair: t => {
        t.git("fetch", "-q", "origin")
        try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
        t.write("shared.txt", "external\nours\n")
        t.ship("Keep both")
        return json({ done: true, summary: "Merged external", checks: [{ what: "cat shared.txt", passed: true, saw: "external ours" }] })
      },
      judge: json({ passed: true, evidence: ["shared.txt has both"], problems: [] }),
    }))
    const qExt = c.post(p3, { title: "External conflict", goal: "shared.txt has both" })
    const doneExt = await c.waitFor(qExt.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    const extBackEv = (doneExt.events ?? []).find(e => e.what === "back" && e.cause === "merge")
    need(extBackEv?.from === "other", `Expected external main conflict to have from="other", got ${JSON.stringify(extBackEv)}`)
  })

  await scenario("normal delivered quest has practically no unknown time and parts add up", async c => {
    const p = c.project({ push: "alone" })
    c.agent(byRole({
      leader: async () => {
        await Bun.sleep(60)
        return json({
          summary: "Add one.txt then two.txt.",
          hard: 1,
          tasks: [
            { n: 1, title: "Write one", plain: "Create the first file.", brief: "Create one.txt", role: "builder", done_means: "one.txt exists", files: ["one.txt"], after: [] },
            { n: 2, title: "Write two", plain: "Create the second file.", brief: "Create two.txt", role: "builder", done_means: "two.txt exists", files: ["two.txt"], after: [1] },
          ],
          tests: ["one.txt and two.txt exist"],
          ask: false,
        })
      },
      builder: async t => {
        await Bun.sleep(60)
        const file = t.title.includes("one") ? "one.txt" : "two.txt"
        t.write(file, `${file}\n`)
        t.ship(`Add ${file}`)
        return json({ done: true, result: `${file} is now in place.`, summary: `Created ${file}`, checks: [{ what: `cat ${file}`, passed: true, saw: file }] })
      },
      check: async () => {
        await Bun.sleep(40)
        return passCheck
      },
      judge: async () => {
        await Bun.sleep(60)
        return json({ passed: true, built: "Added one.txt and two.txt.", evidence: ["both files exist"], problems: [] })
      },
    }))

    const q = c.post(p, { title: "Recorded steps quest", goal: "one.txt and two.txt exist on main" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    const evs = done.events ?? []
    const steps = evs.filter(e => e.what === "step").map(e => e.step)
    for (const kind of ["branch", "start", "join", "send"] as const) {
      need(steps.includes(kind), `Expected step "${kind}" in events, saw ${JSON.stringify(steps)}`)
    }
    for (let i = 1; i < evs.length; i++) {
      const a = evs[i - 1]!, b = evs[i]!
      need(!(a.what === "step" && b.what === "step" && a.step === b.step && a.n === b.n),
        `Consecutive duplicate step event found: ${JSON.stringify([a, b])}`)
    }
    const pNorm = assertPartsAddUp(done, c.tasks(q.id))
    need(pNorm.parts.preparing > 0, `Expected positive preparing time, got ${JSON.stringify(pNorm.parts)}`)
    // Only the tiny tick boundary (~40ms) after planned may be unknown; keep limit generous enough not to flake (< 0.05 min = 3s).
    need(pNorm.parts.unknown < 0.05, `Expected practically no unknown time (< 0.05 min), got ${pNorm.parts.unknown} min (total ${pNorm.minutes} min, parts=${JSON.stringify(pNorm.parts)})`)
  })

  await scenario("new finding in round four goes on and all-new findings stop after round six", async c => {
    // Part A: new must findings in rounds 1..4 go on and deliver in round 5.
    const p1 = c.project({ push: "alone" })
    const judgePrompts: string[] = []
    let j1 = 0, r1 = 0
    c.agent(byRole({
      leader: json({
        summary: "Create app.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write app", brief: "Write app.txt", role: "builder", done_means: "app.txt works", files: ["app.txt"], after: [] }],
        tests: ["app.txt passes"],
        ask: false,
      }),
      builder: t => {
        t.write("app.txt", "v1\n")
        t.ship("Initial app.txt")
        return json({ done: true, summary: "Wrote v1", checks: [{ what: "cat app.txt", passed: true, saw: "v1" }] })
      },
      check: passCheck,
      repair: t => {
        r1++
        t.write("app.txt", `r${r1}\n`)
        t.ship(`Repair ${r1}`)
        return json({ done: true, summary: `Repaired ${r1}`, checks: [{ what: "cat app.txt", passed: true, saw: `r${r1}` }] })
      },
      judge: t => {
        judgePrompts.push(t.message)
        j1++
        if (j1 <= 4) {
          return json({
            passed: false,
            evidence: [`checked round ${j1}`],
            asked: [
              { of: 1, what: "app.txt works", there: true, saw: "base works" },
              { of: 2, what: "extra wish", there: true, saw: "present" },
            ],
            findings: [{ text: `Distinct must bug in round ${j1}`, stops: "must", was: 0 }],
            gone: [],
          })
        }
        return json({
          passed: true,
          built: "Fixed all four rounds of findings in app.txt.",
          evidence: ["all four bugs repaired"],
          asked: [
            { of: 1, what: "app.txt works", there: true, saw: "app.txt passes" },
            { of: 2, what: "extra wish", there: true, saw: "present" },
          ],
          findings: [],
          gone: [],
        })
      },
    }))
    const q1 = c.post(p1, { title: "Four new rounds", goal: "app.txt works", words: ["Keep extra wish"] })
    const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 60_000)
    need(done1.round === 5 && j1 === 5 && r1 === 4, `Expected 5 judge rounds and 4 repairs, saw round=${done1.round} j=${j1} r=${r1}.`)
    need(judgePrompts[0]!.includes("1. app.txt works") && judgePrompts[0]!.includes("2. Keep extra wish"), `Judge prompt must number wishes:\n${judgePrompts[0]}`)
    need(judgePrompts[1]!.includes("#1 [must, open]: Distinct must bug in round 1"), `Round 2 Judge must see #1 open:\n${judgePrompts[1]}`)
    need(judgePrompts[2]!.includes("#1 [must, repaired]: Distinct must bug in round 1") && judgePrompts[2]!.includes("#2 [must, open]: Distinct must bug in round 2"),
      `Round 3 Judge must see #1 repaired and #2 open:\n${judgePrompts[2]}`)
    need(done1.findings?.length === 4 && done1.findings.every(f => f.weight === "must" && !f.open),
      `All 4 must findings must be closed on delivery, got ${JSON.stringify(done1.findings)}`)

    // Part B: all-new must findings stop as stuck after round 6.
    const p2 = c.project({ push: "alone" })
    let j2 = 0, r2 = 0
    c.agent(byRole({
      leader: json({
        summary: "Create six.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write six", brief: "Write six.txt", role: "builder", done_means: "six.txt works", files: ["six.txt"], after: [] }],
        tests: ["six.txt passes"],
        ask: false,
      }),
      builder: t => {
        t.write("six.txt", "v0\n")
        t.ship("Initial six.txt")
        return json({ done: true, summary: "Wrote v0", checks: [{ what: "cat six.txt", passed: true, saw: "v0" }] })
      },
      check: passCheck,
      repair: t => {
        r2++
        t.write("six.txt", `v${r2}\n`)
        t.ship(`Repair ${r2}`)
        return json({ done: true, summary: `Repair ${r2}`, checks: [{ what: "cat six.txt", passed: true, saw: `v${r2}` }] })
      },
      judge: () => {
        j2++
        return json({
          passed: false,
          evidence: [`round ${j2}`],
          findings: [{ text: `Brand new problem number ${j2}`, stops: "must", was: 0 }],
          gone: [],
        })
      },
    }))
    const q2 = c.post(p2, { title: "Six rounds limit", goal: "six.txt works" })
    const stuck2 = await c.waitFor(q2.id, x => x.state === "stuck", 60_000)
    need(stuck2.round === 6 && j2 === 6 && r2 === 5, `Expected stuck at round 6 after 5 repairs, saw round=${stuck2.round} j=${j2} r=${r2}.`)
    need(stuck2.why?.includes("It did not pass in 6 rounds"), `Unexpected stuck why: ${stuck2.why}`)
    need(statusMod.inferStuckCause(stuck2) === "rounds", `Expected rounds stuck cause, got ${statusMod.inferStuckCause(stuck2)}`)
    need(stuck2.findings?.length === 6 && stuck2.left?.findings.length === 1 && stuck2.left.findings[0] === 6,
      `Expected 6 findings and left=[6], got findings=${stuck2.findings?.length} left=${JSON.stringify(stuck2.left)}`)
  })

  await scenario("same finding three times is stuck at round three", async c => {
    // Part A: same finding repeated via `was`, even when Judge tries to downgrade it to `later` with passed:true.
    const p1 = c.project({ push: "alone" })
    let j1 = 0, r1 = 0
    c.agent(byRole({
      leader: json({
        summary: "Create auth.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write auth", brief: "Write auth.txt", role: "builder", done_means: "auth.txt safe", files: ["auth.txt"], after: [] }],
        tests: ["auth.txt safe"],
        ask: false,
      }),
      builder: t => {
        t.write("auth.txt", "open\n")
        t.ship("Write auth")
        return json({ done: true, summary: "Wrote auth", checks: [{ what: "cat auth.txt", passed: true, saw: "open" }] })
      },
      check: passCheck,
      repair: t => {
        r1++
        t.write("auth.txt", `try-${r1}\n`)
        t.ship(`Repair ${r1}`)
        return json({ done: true, summary: `Repair ${r1}`, checks: [{ what: "cat auth.txt", passed: true, saw: `try-${r1}` }] })
      },
      judge: () => {
        j1++
        if (j1 === 1) return json({ passed: false, evidence: ["checked"], findings: [{ text: "Missing auth guard", stops: "must", was: 0 }] })
        if (j1 === 2) return json({ passed: false, evidence: ["checked"], findings: [{ text: "Missing auth guard still present", stops: "must", was: 1 }] })
        // Round 3: tries to downgrade #1 to "later" and mark passed:true — engine must keep it "must" and stop at round 3.
        return json({
          passed: true,
          evidence: ["checked"],
          asked: [{ of: 1, what: "auth.txt safe", there: true, saw: "checked" }],
          findings: [{ text: "Missing auth guard (small)", stops: "later", was: 1 }],
        })
      },
    }))
    const q1 = c.post(p1, { title: "Same finding three times", goal: "auth.txt safe" })
    const stuck1 = await c.waitFor(q1.id, x => x.state === "stuck", 45_000)
    need(stuck1.round === 3 && j1 === 3 && r1 === 2, `Expected stuck at round 3, saw round=${stuck1.round} j=${j1} r=${r1}.`)
    need(stuck1.why?.includes("It did not pass in 3 rounds"), `Unexpected stuck why: ${stuck1.why}`)
    need(stuck1.findings?.length === 1 && stuck1.findings[0]!.weight === "must" && stuck1.findings[0]!.open && stuck1.findings[0]!.rounds.join(",") === "1,2,3",
      `Expected #1 kept as must across rounds 1,2,3, got ${JSON.stringify(stuck1.findings)}`)
    need(stuck1.left?.findings.join(",") === "1", `Expected left=[1], got ${JSON.stringify(stuck1.left)}`)

    // Part B: equal text ignoring spaces and case with was:0 in round 3 counts as NOT new -> stuck at round 3.
    const p2 = c.project({ push: "alone" })
    let j2 = 0, r2 = 0
    c.agent(byRole({
      leader: json({
        summary: "Create ui.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write ui", brief: "Write ui.txt", role: "builder", done_means: "ui.txt ok", files: ["ui.txt"], after: [] }],
        tests: ["ui.txt ok"],
        ask: false,
      }),
      builder: t => {
        t.write("ui.txt", "v0\n")
        t.ship("Write ui")
        return json({ done: true, summary: "Wrote ui", checks: [{ what: "cat ui.txt", passed: true, saw: "v0" }] })
      },
      check: passCheck,
      repair: t => {
        r2++
        t.write("ui.txt", `v${r2}\n`)
        t.ship(`Repair ${r2}`)
        return json({ done: true, summary: `Repair ${r2}`, checks: [{ what: "cat ui.txt", passed: true, saw: `v${r2}` }] })
      },
      judge: () => {
        j2++
        if (j2 === 1) return json({ passed: false, evidence: ["checked"], findings: [{ text: "Missing Error Banner", stops: "must", was: 0 }] })
        if (j2 === 2) return json({ passed: false, evidence: ["checked"], findings: [{ text: "Different round 2 bug", stops: "must", was: 0 }] })
        return json({ passed: false, evidence: ["checked"], findings: [{ text: "  missing   error\nbanner ", stops: "must", was: 0 }] })
      },
    }))
    const q2 = c.post(p2, { title: "Case-insensitive repeat", goal: "ui.txt ok" })
    const stuck2 = await c.waitFor(q2.id, x => x.state === "stuck", 45_000)
    need(stuck2.round === 3 && j2 === 3 && r2 === 2, `Expected stuck at round 3 for text repeat, saw round=${stuck2.round} j=${j2} r=${r2}.`)
    need(stuck2.findings?.length === 2 && stuck2.findings[0]!.rounds.join(",") === "1,3" && stuck2.findings[0]!.open,
      `Repeated text must update #1 rather than create #3, got ${JSON.stringify(stuck2.findings)}`)
  })

  await scenario("only-later findings deliver, are kept in full and make exactly one new quest", async c => {
    const p = c.project({ push: "alone" })
    const longLater = `Polish wording in help banner: ${"detail-".repeat(250)}LATER_TAIL_END`
    let judgeCall = 0, repairPrompt = "", judgeRound2Prompt = ""

    c.agent(byRole({
      leader: json({
        summary: "Create feature.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write feature", brief: "Write feature.txt", role: "builder", done_means: "feature.txt ok", files: ["feature.txt"], after: [] }],
        tests: ["feature.txt ok"],
        ask: false,
      }),
      builder: t => {
        t.write("feature.txt", "part1\n")
        t.ship("Write feature")
        return json({ done: true, summary: "Wrote feature", checks: [{ what: "cat feature.txt", passed: true, saw: "part1" }] })
      },
      check: passCheck,
      repair: t => {
        repairPrompt = t.message
        t.write("feature.txt", "part1\npart2\n")
        t.ship("Add missing second wish")
        return json({ done: true, summary: "Added part2", checks: [{ what: "cat feature.txt", passed: true, saw: "part1 part2" }] })
      },
      judge: t => {
        judgeCall++
        if (judgeCall === 1) {
          // Passing with a later finding but missing wish #2 in asked -> must be rejected as unusable!
          return json({
            passed: true,
            evidence: ["checked feature.txt"],
            asked: [{ of: 1, what: "feature.txt ok", there: true, saw: "present" }],
            findings: [{ text: "Old tiny nit", stops: "later", was: 0 }],
            gone: [],
          })
        }
        if (judgeCall === 2) {
          // Only a later finding, but wish #2 has there:false -> becomes a must finding ("Asked for and not there"), must NOT pass!
          return json({
            passed: true,
            evidence: ["checked feature.txt"],
            asked: [
              { of: 1, what: "feature.txt ok", there: true, saw: "part1 is there" },
              { of: 2, what: "include part2", there: false, saw: "part2 missing from feature.txt" },
            ],
            findings: [{ text: "Old tiny nit", stops: "later", was: 0 }],
            gone: [],
          })
        }
        // Round 2 after repair: Judge writes passed:false next to ONLY a later finding, with valid asked & evidence, and closes #1 via gone.
        judgeRound2Prompt = t.message
        return json({
          passed: false,
          built: "Added feature.txt with both parts.",
          evidence: ["feature.txt has part1 and part2"],
          asked: [
            { of: 1, what: "feature.txt ok", there: true, saw: "part1 is there" },
            { of: 2, what: "include part2", there: true, saw: "part2 is there" },
          ],
          findings: [{ text: longLater, stops: "later", was: 0 }],
          gone: [1],
        })
      },
    }))

    const q = c.post(p, {
      title: "Feature with later nits",
      goal: "feature.txt has part1",
      words: ["Also include part2"],
      room: "room-later",
      by: "owner-1",
    })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(judgeCall === 3 && done.round === 2, `Expected unusable retry + repair + round 2 pass, saw judgeCall=${judgeCall} round=${done.round}.`)
    need(repairPrompt.includes("Asked for and not there:") && repairPrompt.includes("include part2"),
      `Repair prompt must include missing-asked must finding:\n${repairPrompt}`)
    need(!repairPrompt.includes("Old tiny nit"), `Repair prompt must NOT include later findings:\n${repairPrompt}`)
    need(judgeRound2Prompt.includes("#1 [later, open]: Old tiny nit"), `Round 2 Judge must see earlier open later finding:\n${judgeRound2Prompt}`)

    const f1 = done.findings?.find(f => f.n === 1)
    const f2 = done.findings?.find(f => f.n === 2)
    const f3 = done.findings?.find(f => f.n === 3)
    need(f1 && f1.weight === "later" && !f1.open, `Finding #1 must be closed via gone, got ${JSON.stringify(f1)}`)
    need(f2 && f2.weight === "must" && !f2.open, `Finding #2 must be repaired must, got ${JSON.stringify(f2)}`)
    need(f3 && f3.weight === "later" && f3.open && f3.text === longLater, `Finding #3 must keep full text open, got ${JSON.stringify(f3)}`)

    // Make a quest of it — twice! Must create exactly one new quest.
    const countBefore = c.store.all("quest").filter(x => x.project === p.id).length
    c.act(done, "later")
    c.act(done, "later")
    const projQuests = c.store.all("quest").filter(x => x.project === p.id)
    need(projQuests.length === countBefore + 1, `Expected exactly 1 new quest from act('later'), got ${projQuests.length - countBefore}.`)
    const updatedDone = c.store.get("quest", done.id)!
    const made = projQuests.find(x => x.n === updatedDone.laterQuest)
    need(made && made.title === `Small things left from quest ${done.n}`, `Unexpected later quest: ${JSON.stringify(made)}`)
    need(made.room === "room-later" && made.by === "owner-1" && made.hero === done.hero,
      `Later quest must keep room, by, hero: ${JSON.stringify({ room: made.room, by: made.by, hero: made.hero })}`)
    need(made.goal.includes("LATER_TAIL_END") && made.words?.includes(longLater), "Later quest must include full open later finding text.")
    need(!made.goal.includes("Old tiny nit") && !made.words?.includes("Old tiny nit"), "Closed later finding must not be copied into the new quest.")
    c.store.save("project", { ...c.store.get("project", p.id)!, archived: Date.now() })
  })

  await scenario("a 3,000-character finding reaches the repair prompt and helper check in full", async c => {
    const p = c.project({ push: "alone" }, { "shared.txt": "top\nline2\nline3\nline4\nline5\nline6\nline7\nbottom\n" })
    const secret = ["sk", "live", "TrialSecretKey1234567890"].join("_")
    const longJudgeFinding = `LONG_START ${"detail ".repeat(220)}${secret} ${"more ".repeat(320)}TAIL_JUDGE_3100`
    const longHelperProblem = `HELPER_START ${"diff ".repeat(620)}TAIL_HELPER_3100`
    const longShortSaw = `SHORT_START ${"output ".repeat(440)}TAIL_SHORT_3100`
    need(longJudgeFinding.length > 3_000 && longHelperProblem.length > 3_000 && longShortSaw.length > 3_000, "Test findings must exceed 3,000 chars.")
    let judgeCall = 0, shortCall = 0, t1CheckCall = 0, repairCall = 0
    let builderRedoPrompt = "", repair1Prompt = "", repair2Prompt = "", repairChecks = 0

    c.agent(byRole({
      leader: json({
        summary: "Edit top of shared.txt and add extra.txt.",
        hard: 1,
        tasks: [
          { n: 1, title: "Edit top", brief: "Change top line", role: "builder", done_means: "shared.txt updated", files: ["shared.txt"], after: [] },
          { n: 2, title: "Add extra", brief: "Create extra.txt", role: "builder", done_means: "extra.txt exists", files: ["extra.txt"], after: [1] },
        ],
        tests: ["shared.txt updated"],
        ask: false,
      }),
      builder: t => {
        if (t.title.includes("Add extra")) {
          t.write("extra.txt", "ok\n")
          t.ship("Add extra.txt")
          return json({ done: true, summary: "Added extra.txt", checks: [{ what: "cat extra.txt", passed: true, saw: "ok" }] })
        }
        if (t.turn === 2) builderRedoPrompt = t.message
        const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
        t.write("shared.txt", t.turn === 1 ? cur.replace("top\n", "v0\n") : cur.replace("v0\n", "v1\n"))
        t.ship(t.turn === 1 ? "Write v0" : "Write v1")
        return json({ done: true, summary: t.turn === 1 ? "Wrote v0" : "Wrote v1", checks: [{ what: "cat shared.txt", passed: true, saw: t.turn === 1 ? "v0" : "v1" }] })
      },
      check: t => {
        if (t.title.includes("[T1][CHECK]")) {
          t1CheckCall++
          if (t1CheckCall === 1) return json({ passed: false, checks: [{ what: "bun test", passed: false, saw: "failed" }], problems: [longHelperProblem] })
        }
        if (t.title.includes("[T3][CHECK]") || t.title.includes("[T4][CHECK]")) repairChecks++
        if (!t.title.includes("[T")) {
          shortCall++
          return json({ passed: false, checks: [{ what: "bun test", passed: false, saw: longShortSaw }], problems: [] })
        }
        return passCheck
      },
      repair: t => {
        repairCall++
        if (repairCall === 1) repair1Prompt = t.message
        if (repairCall === 2) repair2Prompt = t.message
        const cur = readFileSync(join(t.worktree, "shared.txt"), "utf8")
        t.write("shared.txt", cur.replace(/v\d\n/, repairCall === 1 ? "v2\n" : "v3\n"))
        t.ship(`Repair ${t.title}`)
        return json({ done: true, summary: "Repaired", checks: [{ what: "cat shared.txt", passed: true, saw: "ok" }] })
      },
      judge: () => {
        judgeCall++
        if (judgeCall === 1) {
          return json({ passed: false, evidence: ["found long bug"], findings: [{ text: longJudgeFinding, stops: "must", was: 0 }] })
        }
        if (judgeCall === 2) {
          // Move main cleanly so shortCheck runs!
          const dir = `${root}/repos/long-short-${Date.now()}`
          gitCmd(["clone", "-q", p.url, dir])
          const cur = readFileSync(join(dir, "shared.txt"), "utf8")
          writeFileSync(join(dir, "shared.txt"), cur.replace("bottom\n", "main-bottom\n"))
          gitCmd(["commit", "-qam", "Main changed bottom"], dir)
          gitCmd(["push", "-q", "origin", "main"], dir)
          rmSync(dir, { recursive: true, force: true })
          return json({ passed: true, evidence: ["v2 ok"], problems: [] })
        }
        return json({ passed: true, evidence: ["v3 ok with main"], problems: [] })
      },
    }))

    const q = c.post(p, { title: "Long finding test", goal: "shared.txt works" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(t1CheckCall === 2 && judgeCall === 3 && shortCall === 1 && repairChecks === 0, `Expected 2 T1 checks, 3 judge calls, 1 short check and 0 repair checks, saw t1Check=${t1CheckCall} judge=${judgeCall} short=${shortCall} repairChecks=${repairChecks}.`)
    need(builderRedoPrompt.includes("HELPER_START") && builderRedoPrompt.includes("TAIL_HELPER_3100"),
      "Builder helper check 3,000+ char problem must reach builder redo prompt in full.")
    need(repair1Prompt.includes("LONG_START") && repair1Prompt.includes("TAIL_JUDGE_3100") && repair1Prompt.includes("(hidden)") && !repair1Prompt.includes(secret),
      "Judge 3,000+ char finding must reach repair prompt in full with secret hidden.")
    need(repair2Prompt.includes("SHORT_START") && repair2Prompt.includes("TAIL_SHORT_3100"),
      "Short check 3,000+ char failed check must reach repair prompt in full.")
    need(done.findings?.some(f => f.text.includes("TAIL_JUDGE_3100")) && done.findings?.some(f => f.text.includes("TAIL_SHORT_3100")),
      "Both long findings must be kept in full on quest.findings.")
  })

  await scenario("Try again and add on a stuck quest start with repairing the last findings in full", async c => {
    // Part A: act(stuck, "again") begins with a repair task holding the last 3,000-char finding in full, keeps findings for next Judge.
    const p1 = c.project({ push: "alone" })
    const longStuck = `STUCK_START ${"context ".repeat(390)}STUCK_TAIL_END`
    let j1 = 0, r1 = 0, firstAfterAgain = "", repairAfterAgainPrompt = "", judgeAfterAgainPrompt = ""
    let afterAgain = false

    c.agent(byRole({
      leader: json({
        summary: "Create stuck.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write stuck", brief: "Write stuck.txt", role: "builder", done_means: "stuck.txt fixed", files: ["stuck.txt"], after: [] }],
        tests: ["stuck.txt fixed"],
        ask: false,
      }),
      builder: t => {
        t.write("stuck.txt", "v0\n")
        t.ship("Initial")
        return json({ done: true, summary: "Wrote v0", checks: [{ what: "cat stuck.txt", passed: true, saw: "v0" }] })
      },
      check: passCheck,
      repair: t => {
        if (afterAgain && !firstAfterAgain) firstAfterAgain = t.title
        if (afterAgain) repairAfterAgainPrompt = t.message
        r1++
        t.write("stuck.txt", `r${r1}\n`)
        t.ship(`Repair ${r1}`)
        return json({ done: true, summary: `Repair ${r1}`, checks: [{ what: "cat stuck.txt", passed: true, saw: `r${r1}` }] })
      },
      judge: t => {
        if (afterAgain && !firstAfterAgain) firstAfterAgain = t.title
        if (afterAgain) judgeAfterAgainPrompt = t.message
        j1++
        if (j1 <= 2) return json({ passed: false, evidence: ["still broken"], findings: [{ text: "Recurring bug", stops: "must", was: j1 === 1 ? 0 : 1 }] })
        if (j1 === 3) return json({ passed: false, evidence: ["still broken r3"], findings: [{ text: longStuck, stops: "must", was: 1 }] })
        return json({ passed: true, evidence: ["now fixed"], findings: [] })
      },
    }))

    const q1 = c.post(p1, { title: "Try again after stuck", goal: "stuck.txt fixed" })
    const stuck1 = await c.waitFor(q1.id, x => x.state === "stuck", 45_000)
    need(stuck1.round === 3 && stuck1.left?.findings.join(",") === "1" && stuck1.left.files?.includes("stuck.txt"),
      `Expected left with finding 1 and stuck.txt, got ${JSON.stringify(stuck1.left)}`)
    afterAgain = true
    c.act(stuck1, "again")
    const afterAct1 = c.store.get("quest", q1.id)!
    need(!afterAct1.left && afterAct1.round === 1 && afterAct1.findings?.length === 1,
      `act('again') must clear left, reset round=1 and keep findings: ${JSON.stringify({ left: afterAct1.left, round: afterAct1.round, findings: afterAct1.findings?.length })}`)
    const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(firstAfterAgain.includes("[REPAIR]"), `First agent after Try again must be REPAIR, got "${firstAfterAgain}".`)
    need(repairAfterAgainPrompt.includes("STUCK_START") && repairAfterAgainPrompt.includes("STUCK_TAIL_END") && repairAfterAgainPrompt.includes("stuck.txt"),
      "Repair after Try again must get the full last finding and changed files.")
    need(judgeAfterAgainPrompt.includes("Earlier findings:") && judgeAfterAgainPrompt.includes("STUCK_TAIL_END"),
      "Next Judge after Try again must still receive earlier findings in full.")
    need(done1.round === 1 && j1 === 4 && r1 === 3, `Expected round=1 delivery with 4 judges and 3 repairs, saw round=${done1.round} j=${j1} r=${r1}.`)

    // Part B: add() on a stuck quest with left runs the repair task FIRST, then the added-words task.
    const p2 = c.project({ push: "alone" })
    const longAddStuck = `ADD_STUCK_START ${"context ".repeat(390)}ADD_STUCK_TAIL`
    let j2 = 0, r2 = 0, afterAdd = false
    const orderAfterAdd: string[] = []
    let addRepairPrompt = "", addBuilderPrompt = ""

    c.agent(byRole({
      leader: json({
        summary: "Create doc.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write doc", brief: "Write doc.txt", role: "builder", done_means: "doc.txt ok", files: ["doc.txt"], after: [] }],
        tests: ["doc.txt ok"],
        ask: false,
      }),
      builder: t => {
        if (afterAdd) { orderAfterAdd.push("builder"); addBuilderPrompt = t.message }
        t.write("doc.txt", afterAdd ? "repaired\nfooter\n" : "v0\n")
        t.ship(afterAdd ? "Add footer" : "Write v0")
        return json({ done: true, summary: afterAdd ? "Added footer" : "Wrote v0", checks: [{ what: "cat doc.txt", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      repair: t => {
        r2++
        if (afterAdd) { orderAfterAdd.push("repair"); addRepairPrompt = t.message }
        t.write("doc.txt", afterAdd ? "repaired\n" : `try-${r2}\n`)
        t.ship(`Repair doc ${r2}`)
        return json({ done: true, summary: `Repaired doc ${r2}`, checks: [{ what: "cat doc.txt", passed: true, saw: "repaired" }] })
      },
      judge: () => {
        j2++
        if (j2 <= 2) return json({ passed: false, evidence: ["broken"], findings: [{ text: "Doc broken", stops: "must", was: j2 === 1 ? 0 : 1 }] })
        if (j2 === 3) return json({ passed: false, evidence: ["broken r3"], findings: [{ text: longAddStuck, stops: "must", was: 1 }] })
        return json({ passed: true, evidence: ["repaired with footer"], findings: [] })
      },
    }))

    const q2 = c.post(p2, { title: "Add on stuck", goal: "doc.txt ok" })
    const stuck2 = await c.waitFor(q2.id, x => x.state === "stuck", 45_000)
    need(!!stuck2.left?.findings.length, "Expected left set on stuck quest before add().")
    afterAdd = true
    quests.add(stuck2, "Also add a footer")
    const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(orderAfterAdd.join(",") === "repair,builder", `Expected repair then added-words builder, got ${JSON.stringify(orderAfterAdd)}`)
    need(addRepairPrompt.includes("ADD_STUCK_START") && addRepairPrompt.includes("ADD_STUCK_TAIL"),
      "Repair task from add() on stuck quest must get full last finding.")
    need(addBuilderPrompt.includes("Also add a footer"), `Added-words builder must get added text:\n${addBuilderPrompt}`)
    need(c.mainFile(p2, "doc.txt") === "repaired\nfooter\n", `Unexpected doc.txt: ${c.mainFile(p2, "doc.txt")}`)
    need(done2.state === "delivered" && !done2.left, "Quest must deliver cleanly with left cleared.")
  })

  await scenario("findings sharing an earlier was keep every text, weight and round limit", async c => {
    // Part A: two musts with the same was both reach repair in full; in round 3, one by was + one by equal text
    // still keep both texts and count as not new for the 3-round limit.
    const p1 = c.project({ push: "alone" })
    const longMustA = `MUST_A_START ${"alpha ".repeat(120)}MUST_A_TAIL`
    const longMustB = `MUST_B_START ${"beta ".repeat(120)}MUST_B_TAIL`
    let j1 = 0, r1 = 0
    const repairPrompts1: string[] = []
    const judgePrompts1: string[] = []
    c.agent(byRole({
      leader: json({
        summary: "Create login.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write login", brief: "Write login.txt", role: "builder", done_means: "login.txt works", files: ["login.txt"], after: [] }],
        tests: ["login.txt works"],
        ask: false,
      }),
      builder: t => {
        t.write("login.txt", "v0\n")
        t.ship("Initial login")
        return json({ done: true, summary: "Wrote v0", checks: [{ what: "cat login.txt", passed: true, saw: "v0" }] })
      },
      check: passCheck,
      repair: t => {
        r1++
        repairPrompts1.push(t.message)
        t.write("login.txt", `r${r1}\n`)
        t.ship(`Repair ${r1}`)
        return json({ done: true, summary: `Repair ${r1}`, checks: [{ what: "cat login.txt", passed: true, saw: `r${r1}` }] })
      },
      judge: t => {
        judgePrompts1.push(t.message)
        j1++
        if (j1 === 1) {
          return json({ passed: false, evidence: ["r1"], findings: [{ text: "Original login bug", stops: "must", was: 0 }] })
        }
        if (j1 === 2) {
          return json({
            passed: false,
            evidence: ["r2"],
            findings: [
              { text: longMustA, stops: "must", was: 1 },
              { text: longMustB, stops: "must", was: 1 },
            ],
          })
        }
        // Round 3: one by was:1, one matching #1 by equal text with was:0, plus a later with was:1 -> stuck at round 3.
        return json({
          passed: false,
          evidence: ["r3"],
          findings: [
            { text: "Login still fails on empty email", stops: "must", was: 1 },
            { text: longMustA, stops: "must", was: 0 },
            { text: "Polish login button spacing", stops: "later", was: 1 },
          ],
        })
      },
    }))
    const q1 = c.post(p1, { title: "Two musts same was", goal: "login.txt works" })
    const stuck1 = await c.waitFor(q1.id, x => x.state === "stuck", 45_000)
    need(stuck1.round === 3 && j1 === 3 && r1 === 2, `Expected stuck at round 3 after 2 repairs, saw round=${stuck1.round} j=${j1} r=${r1}.`)
    need(repairPrompts1[1]!.includes("MUST_A_START") && repairPrompts1[1]!.includes("MUST_A_TAIL")
      && repairPrompts1[1]!.includes("MUST_B_START") && repairPrompts1[1]!.includes("MUST_B_TAIL"),
      `Round 2 repair prompt must include both musts in full:\n${repairPrompts1[1]}`)
    need(judgePrompts1[2]!.includes(`#1 [must, open]: ${longMustA}`) && judgePrompts1[2]!.includes(`#2 [must, open]: ${longMustB}`),
      `Round 3 Judge must see both #1 and #2 open in full:\n${judgePrompts1[2]}`)
    need(stuck1.findings?.length === 4, `Expected 4 findings kept, got ${JSON.stringify(stuck1.findings)}`)
    need(stuck1.findings[0]!.text === "Login still fails on empty email" && stuck1.findings[0]!.weight === "must" && stuck1.findings[0]!.open,
      `Unexpected #1: ${JSON.stringify(stuck1.findings[0])}`)
    need(stuck1.findings[1]!.text === longMustB && stuck1.findings[1]!.weight === "must" && !stuck1.findings[1]!.open,
      `Unexpected #2: ${JSON.stringify(stuck1.findings[1])}`)
    need(stuck1.findings[2]!.text === longMustA && stuck1.findings[2]!.weight === "must" && stuck1.findings[2]!.open,
      `Unexpected #3: ${JSON.stringify(stuck1.findings[2])}`)
    need(stuck1.findings[3]!.text === "Polish login button spacing" && stuck1.findings[3]!.weight === "later" && stuck1.findings[3]!.open,
      `Unexpected #4: ${JSON.stringify(stuck1.findings[3])}`)
    need(stuck1.left?.findings.join(",") === "1,3", `Expected left=[1,3], got ${JSON.stringify(stuck1.left)}`)

    // Part B: a must and a later with the same was (tested in both orders: must-then-later and later-then-must)
    // keep both texts, never replace the must's text with the later's, and send the must to repair.
    for (const order of ["must-first", "later-first"] as const) {
      const p2 = c.project({ push: "alone" })
      let j2 = 0, r2 = 0
      const repairPrompts2: string[] = []
      c.agent(byRole({
        leader: json({
          summary: "Create save.txt.",
          hard: 1,
          tasks: [{ n: 1, title: "Write save", brief: "Write save.txt", role: "builder", done_means: "save.txt works", files: ["save.txt"], after: [] }],
          tests: ["save.txt works"],
          ask: false,
        }),
        builder: t => {
          t.write("save.txt", "v0\n")
          t.ship("Initial save")
          return json({ done: true, summary: "Wrote v0", checks: [{ what: "cat save.txt", passed: true, saw: "v0" }] })
        },
        check: passCheck,
        repair: t => {
          r2++
          repairPrompts2.push(t.message)
          t.write("save.txt", `r${r2}\n`)
          t.ship(`Repair ${r2}`)
          return json({ done: true, summary: `Repair ${r2}`, checks: [{ what: "cat save.txt", passed: true, saw: `r${r2}` }] })
        },
        judge: () => {
          j2++
          if (j2 === 1) {
            return json({ passed: false, evidence: ["r1"], findings: [{ text: "Save drops edits", stops: "must", was: 0 }] })
          }
          if (j2 === 2) {
            const mustItem = { text: "Save still drops concurrent edits", stops: "must", was: 1 }
            const laterItem = { text: "Align save button icon", stops: "later", was: 1 }
            return json({
              passed: true,
              evidence: ["r2"],
              asked: [{ of: 1, what: "save.txt works", there: true, saw: "checked" }],
              findings: order === "must-first" ? [mustItem, laterItem] : [laterItem, mustItem],
            })
          }
          return json({
            passed: true,
            built: "Fixed save.txt.",
            evidence: ["r3"],
            asked: [{ of: 1, what: "save.txt works", there: true, saw: "works" }],
            findings: [],
            gone: [],
          })
        },
      }))
      const q2 = c.post(p2, { title: `Must and later same was (${order})`, goal: "save.txt works" })
      const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      need(done2.round === 3 && j2 === 3 && r2 === 2, `${order}: expected round=3 j=3 r=2, saw round=${done2.round} j=${j2} r=${r2}.`)
      need(repairPrompts2[1]!.includes("Save still drops concurrent edits") && !repairPrompts2[1]!.includes("Align save button icon"),
        `${order}: round 2 repair must get must text and not later text:\n${repairPrompts2[1]}`)
      const fMust = done2.findings?.find(f => f.text === "Save still drops concurrent edits")
      const fLater = done2.findings?.find(f => f.text === "Align save button icon")
      need(fMust && fMust.weight === "must" && !fMust.open, `${order}: expected closed must finding, got ${JSON.stringify(done2.findings)}`)
      need(fLater && fLater.weight === "later" && fLater.open && fLater.n !== fMust.n,
        `${order}: expected open later finding with its own number, got ${JSON.stringify(done2.findings)}`)
    }

    // Part C: two laters with the same was are both kept open in full with their own numbers.
    const p3 = c.project({ push: "alone" })
    let j3 = 0
    c.agent(byRole({
      leader: json({
        summary: "Create polish.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write polish", brief: "Write polish.txt", role: "builder", done_means: "polish.txt works", files: ["polish.txt"], after: [] }],
        tests: ["polish.txt works"],
        ask: false,
      }),
      builder: t => {
        t.write("polish.txt", "v0\n")
        t.ship("Initial polish")
        return json({ done: true, summary: "Wrote v0", checks: [{ what: "cat polish.txt", passed: true, saw: "v0" }] })
      },
      check: passCheck,
      repair: t => {
        t.write("polish.txt", "v1\n")
        t.ship("Repair polish")
        return json({ done: true, summary: "Repaired", checks: [{ what: "cat polish.txt", passed: true, saw: "v1" }] })
      },
      judge: () => {
        j3++
        if (j3 === 1) {
          return json({
            passed: false,
            evidence: ["r1"],
            findings: [
              { text: "Crash on start", stops: "must", was: 0 },
              { text: "Initial wording nit", stops: "later", was: 0 },
            ],
          })
        }
        return json({
          passed: true,
          built: "Fixed polish.txt.",
          evidence: ["r2"],
          asked: [{ of: 1, what: "polish.txt works", there: true, saw: "works" }],
          findings: [
            { text: "Wording nit on header", stops: "later", was: 2 },
            { text: "Wording nit on footer", stops: "later", was: 2 },
          ],
          gone: [],
        })
      },
    }))
    const q3 = c.post(p3, { title: "Two laters same was", goal: "polish.txt works" })
    const done3 = await c.waitFor(q3.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(done3.round === 2 && j3 === 2, `Expected delivery in round 2, saw round=${done3.round} j=${j3}.`)
    const openLaters = (done3.findings ?? []).filter(f => f.weight === "later" && f.open)
    need(openLaters.length === 2
      && openLaters.some(f => f.n === 2 && f.text === "Wording nit on header")
      && openLaters.some(f => f.n === 3 && f.text === "Wording nit on footer"),
      `Expected both laters kept open with distinct numbers, got ${JSON.stringify(done3.findings)}`)
    c.act(done3, "later")
    const laterQ = c.store.all("quest").find(x => x.project === p3.id && x.n === c.store.get("quest", done3.id)?.laterQuest)
    need(laterQ && laterQ.words?.includes("Wording nit on header") && laterQ.words?.includes("Wording nit on footer"),
      `Follow-up later quest must include both later texts, got ${JSON.stringify(laterQ)}`)
    c.store.save("project", { ...c.store.get("project", p3.id)!, archived: Date.now() })
  })

  await scenario("missing wish with there:false reaches repair alongside another must finding", async c => {
    const p = c.project({ push: "alone" })
    let j = 0, r = 0
    let repairPrompt = "", judgeRound2Prompt = ""
    c.agent(byRole({
      leader: json({
        summary: "Create core.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write core", brief: "Write core.txt", role: "builder", done_means: "core.txt works", files: ["core.txt"], after: [] }],
        tests: ["core.txt works"],
        ask: false,
      }),
      builder: t => {
        t.write("core.txt", "core\n")
        t.ship("Write core")
        return json({ done: true, summary: "Wrote core", checks: [{ what: "cat core.txt", passed: true, saw: "core" }] })
      },
      check: passCheck,
      repair: t => {
        r++
        repairPrompt = t.message
        t.write("core.txt", "core fixed\nversion 1\n")
        t.ship("Fix crash and add footer")
        return json({ done: true, summary: "Fixed both", checks: [{ what: "cat core.txt", passed: true, saw: "core fixed version 1" }] })
      },
      judge: t => {
        j++
        if (j === 1) {
          return json({
            passed: false,
            evidence: ["checked core.txt"],
            asked: [
              { of: 1, what: "core.txt works", there: true, saw: "core present" },
              { of: 2, what: "Include version footer", there: false, saw: "footer missing from core.txt" },
            ],
            findings: [{ text: "Crash on empty input", stops: "must", was: 0 }],
            gone: [],
          })
        }
        judgeRound2Prompt = t.message
        return json({
          passed: true,
          built: "Fixed empty input crash and added version footer.",
          evidence: ["core.txt handles empty input and has footer"],
          asked: [
            { of: 1, what: "core.txt works", there: true, saw: "core fixed" },
            { of: 2, what: "Include version footer", there: true, saw: "version 1 present" },
          ],
          findings: [],
          gone: [],
        })
      },
    }))
    const q = c.post(p, { title: "Missing wish with must finding", goal: "core.txt works", words: ["Include version footer"] })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(done.round === 2 && j === 2 && r === 1, `Expected 1 repair and round 2 delivery, saw round=${done.round} j=${j} r=${r}.`)
    need(repairPrompt.includes("Crash on empty input") && repairPrompt.includes("Asked for and not there: Include version footer (footer missing from core.txt)"),
      `Repair prompt must include both the must finding and the there:false wish:\n${repairPrompt}`)
    need(judgeRound2Prompt.includes("#1 [must, open]: Crash on empty input")
      && judgeRound2Prompt.includes("#2 [must, open]: Asked for and not there: Include version footer (footer missing from core.txt)"),
      `Round 2 Judge must see both must findings:\n${judgeRound2Prompt}`)
    need(done.findings?.length === 2 && done.findings.every(f => f.weight === "must" && !f.open),
      `Both must findings must be closed on delivery, got ${JSON.stringify(done.findings)}`)
  })

  await scenario("missing wishes count as new when new or repeating a new finding, and stop at round three when repeated", async c => {
    const simpleLeader = (file: string) => json({
      summary: `Create ${file}.`,
      hard: 1,
      tasks: [{ n: 1, title: `Write ${file}`, brief: `Write ${file}`, role: "builder", done_means: `${file} works`, files: [file], after: [] }],
      tests: [`${file} works`],
      ask: false,
    })
    const simpleBuilder = (file: string) => (t: Turn) => {
      t.write(file, "v0\n")
      t.ship(`Write ${file}`)
      return json({ done: true, summary: `Wrote ${file}`, checks: [{ what: `cat ${file}`, passed: true, saw: "v0" }] })
    }
    const simpleRepair = (file: string, count: { n: number }) => (t: Turn) => {
      count.n++
      t.write(file, `r${count.n}\n`)
      t.ship(`Repair ${count.n}`)
      return json({ done: true, summary: `Repair ${count.n}`, checks: [{ what: `cat ${file}`, passed: true, saw: `r${count.n}` }] })
    }

    // Part A: wish 1 marked there:false (without was) repeating each round's new must finding goes past round 3 and delivers in round 5.
    {
      const p = c.project({ push: "alone" })
      let j = 0, firstPrompt = ""
      const rep = { n: 0 }
      const bugs = [
        { finding: "src/app.ts: parser crashes on empty input stream", saw: "parser crashes on empty input" },
        { finding: "src/sort.ts: wrong sort order when priorities tie", saw: "wrong sort order when priorities tie" },
        { finding: "src/save.ts: timeout during concurrent file write", saw: "timeout during concurrent file write" },
        { finding: "src/cli.ts: exit code is zero on invalid flag", saw: "exit code zero on invalid flag" },
      ]
      c.agent(byRole({
        leader: simpleLeader("repeat.txt"),
        builder: simpleBuilder("repeat.txt"),
        check: passCheck,
        repair: simpleRepair("repeat.txt", rep),
        judge: t => {
          if (!firstPrompt) firstPrompt = t.message
          j++
          if (j <= bugs.length) {
            const b = bugs[j - 1]!
            return json({
              passed: false,
              evidence: [`checked round ${j}`],
              asked: [{ of: 1, what: "repeat.txt works", there: false, saw: b.saw }],
              findings: [{ text: b.finding, stops: "must", was: 0 }],
              gone: [],
            })
          }
          return json({
            passed: true,
            built: "Fixed all four bugs in repeat.txt.",
            evidence: ["all four fixed"],
            asked: [{ of: 1, what: "repeat.txt works", there: true, saw: "all checks pass" }],
            findings: [],
            gone: [],
          })
        },
      }))
      const q = c.post(p, { title: "Goal false repeats new finding", goal: "repeat.txt works" })
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 60_000)
      need(firstPrompt.includes('When "there": false, set "was" as in "findings"'), `Judge prompt must explain was on asked:\n${firstPrompt}`)
      need(done.round === 5 && j === 5 && rep.n === 4, `Part A expected round=5 j=5 r=4, saw round=${done.round} j=${j} r=${rep.n}.`)
      need(done.findings?.length === 4 && done.findings.every(f => !f.open),
        `Part A expected 4 closed findings without duplicate Asked entries, got ${JSON.stringify(done.findings)}`)
    }

    // Part B: wish 1 marked there:false with explicit was:0 in rounds 1..4 (no findings array) goes past round 3 and delivers in round 5.
    {
      const p = c.project({ push: "alone" })
      let j = 0
      const rep = { n: 0 }
      c.agent(byRole({
        leader: simpleLeader("waszero.txt"),
        builder: simpleBuilder("waszero.txt"),
        check: passCheck,
        repair: simpleRepair("waszero.txt", rep),
        judge: () => {
          j++
          if (j <= 4) {
            return json({
              passed: false,
              evidence: [`round ${j}`],
              asked: [{ of: 1, what: "waszero.txt works", there: false, saw: `different problem number ${j}`, was: 0 }],
              findings: [],
              gone: [],
            })
          }
          return json({
            passed: true,
            built: "All four missing-wish problems resolved.",
            evidence: ["all resolved"],
            asked: [{ of: 1, what: "waszero.txt works", there: true, saw: "works now" }],
            findings: [],
            gone: [],
          })
        },
      }))
      const q = c.post(p, { title: "Asked was:0 each round", goal: "waszero.txt works" })
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 60_000)
      need(done.round === 5 && j === 5 && rep.n === 4, `Part B expected round=5 j=5 r=4, saw round=${done.round} j=${j} r=${rep.n}.`)
    }

    // Part C: different numbered wishes missing in rounds 1, 2, 3 (without was, findings: []) count as new and go on to round 4.
    {
      const p = c.project({ push: "alone" })
      let j = 0
      const rep = { n: 0 }
      c.agent(byRole({
        leader: simpleLeader("wishes.txt"),
        builder: simpleBuilder("wishes.txt"),
        check: passCheck,
        repair: simpleRepair("wishes.txt", rep),
        judge: () => {
          j++
          const missingOf = j <= 3 ? j + 1 : 0
          return json({
            passed: missingOf === 0,
            built: missingOf === 0 ? "All wishes delivered." : undefined,
            evidence: [`round ${j}`],
            asked: [
              { of: 1, what: "wishes.txt works", there: true, saw: "core works" },
              { of: 2, what: "Dark mode", there: missingOf !== 2, saw: missingOf === 2 ? "dark mode missing" : "dark mode ok" },
              { of: 3, what: "CSV export", there: missingOf !== 3, saw: missingOf === 3 ? "CSV export missing" : "CSV export ok" },
              { of: 4, what: "Keyboard shortcut", there: missingOf !== 4, saw: missingOf === 4 ? "shortcut missing" : "shortcut ok" },
            ],
            findings: [],
            gone: [],
          })
        },
      }))
      const q = c.post(p, { title: "Different missing wishes", goal: "wishes.txt works", words: ["Dark mode", "CSV export", "Keyboard shortcut"] })
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 60_000)
      need(done.round === 4 && j === 4 && rep.n === 3, `Part C expected round=4 j=4 r=3, saw round=${done.round} j=${j} r=${rep.n}.`)
    }

    // Part D: same missing wish (of:2, reworded saw, no was) in 3 rounds alongside new findings each round -> stuck at round 3.
    {
      const p = c.project({ push: "alone" })
      let j = 0
      const rep = { n: 0 }
      const saws = ["footer missing from page", "footer still absent", "no version footer rendered"]
      c.agent(byRole({
        leader: simpleLeader("stuckwish.txt"),
        builder: simpleBuilder("stuckwish.txt"),
        check: passCheck,
        repair: simpleRepair("stuckwish.txt", rep),
        judge: () => {
          j++
          return json({
            passed: false,
            evidence: [`round ${j}`],
            asked: [
              { of: 1, what: "stuckwish.txt works", there: true, saw: "core works" },
              { of: 2, what: "Include version footer", there: false, saw: saws[j - 1] ?? "still missing" },
            ],
            findings: [{ text: `Unrelated new bug number ${j} in parser`, stops: "must", was: 0 }],
            gone: [],
          })
        },
      }))
      const q = c.post(p, { title: "Same missing wish three rounds", goal: "stuckwish.txt works", words: ["Include version footer"] })
      const stuck = await c.waitFor(q.id, x => x.state === "stuck", 45_000)
      need(stuck.round === 3 && j === 3 && rep.n === 2, `Part D expected stuck at round=3 j=3 r=2, saw round=${stuck.round} j=${j} r=${rep.n}.`)
      const footerFinding = stuck.findings?.find(f => f.wishes?.includes(2))
      need(footerFinding && footerFinding.rounds.join(",") === "1,2,3" && footerFinding.open,
        `Part D expected wish-2 finding across rounds 1,2,3, got ${JSON.stringify(stuck.findings)}`)
    }

    // Part E: same missing wish with explicit was:1 on asked -> stuck at round 3.
    {
      const p = c.project({ push: "alone" })
      let j = 0
      const rep = { n: 0 }
      c.agent(byRole({
        leader: simpleLeader("wasone.txt"),
        builder: simpleBuilder("wasone.txt"),
        check: passCheck,
        repair: simpleRepair("wasone.txt", rep),
        judge: () => {
          j++
          return json({
            passed: false,
            evidence: [`round ${j}`],
            asked: [{ of: 1, what: "wasone.txt works", there: false, saw: `still broken try ${j}`, was: j === 1 ? 0 : 1 }],
            findings: [],
            gone: [],
          })
        },
      }))
      const q = c.post(p, { title: "Asked was:1 three rounds", goal: "wasone.txt works" })
      const stuck = await c.waitFor(q.id, x => x.state === "stuck", 45_000)
      need(stuck.round === 3 && j === 3 && rep.n === 2, `Part E expected stuck at round=3 j=3 r=2, saw round=${stuck.round} j=${j} r=${rep.n}.`)
      need(stuck.findings?.length === 1 && stuck.findings[0]!.rounds.join(",") === "1,2,3",
        `Part E expected single finding across 1,2,3, got ${JSON.stringify(stuck.findings)}`)
    }

    // Part F: same missing wish with was:0 and equal normalized text in round 1 and round 3 -> stuck at round 3.
    {
      const p = c.project({ push: "alone" })
      let j = 0
      const rep = { n: 0 }
      c.agent(byRole({
        leader: simpleLeader("normasked.txt"),
        builder: simpleBuilder("normasked.txt"),
        check: passCheck,
        repair: simpleRepair("normasked.txt", rep),
        judge: () => {
          j++
          if (j === 2) {
            return json({
              passed: false,
              evidence: ["round 2"],
              asked: [{ of: 1, what: "normasked.txt works", there: false, saw: "different round 2 issue", was: 0 }],
              findings: [],
              gone: [],
            })
          }
          return json({
            passed: false,
            evidence: [`round ${j}`],
            asked: [{ of: 1, what: j === 1 ? "normasked.txt works" : "  NORMASKED.TXT   works ", there: false, saw: j === 1 ? "Export Missing" : "  export   missing ", was: 0 }],
            findings: [],
            gone: [],
          })
        },
      }))
      const q = c.post(p, { title: "Asked equal text with was:0", goal: "normasked.txt works" })
      const stuck = await c.waitFor(q.id, x => x.state === "stuck", 45_000)
      need(stuck.round === 3 && j === 3 && rep.n === 2, `Part F expected stuck at round=3 j=3 r=2, saw round=${stuck.round} j=${j} r=${rep.n}.`)
      need(stuck.findings?.length === 2 && stuck.findings[0]!.rounds.join(",") === "1,3" && stuck.findings[0]!.open,
        `Part F expected round 3 repeat to reopen #1, got ${JSON.stringify(stuck.findings)}`)
    }
  })

  await scenario("model: God changed between messages, changed back, and during a turn", async c => {
    await catalogMod.refreshModels()
    const p = c.project({
      name: "GodModel",
      models: { ...defaultModels, god: "claudeAgent/claude-opus-5-6:medium" },
      memory: [{ id: "mem-keep", text: "Always keep memory intact.", at: Date.now() }],
    })
    const existingQuest = c.post(p, { title: "Keep this quest", goal: "Quest stays across God model changes" })
    c.act(existingQuest, "pause")

    const seen: { thread: string; model: string; message: string; turn: number }[] = []
    let slowTurn = false
    c.agent(byRole({
      god: t => {
        seen.push({ thread: t.thread, model: t.model, message: t.message, turn: t.turn })
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        if (slowTurn) {
          slowTurn = false
          return { text: "", status: "running" }
        }
        return json({ reply: `Answered by ${t.model}`, asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [] })
      },
    }))

    // Turn 1: initial model.
    const n1 = god.wish(p, { text: "First question" })
    await c.waitUntil("turn 1 finishes", () => c.store.get("message", n1.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
    const after1 = c.store.get("project", p.id)!
    const firstThread = after1.god!.thread
    const firstServer = after1.god!.server
    need(seen[0]?.model === "claudeAgent/claude-opus-5-6:medium", `Expected initial model, got ${seen[0]?.model}`)

    // Change away and change back before next message -> only last line kept, nothing new started!
    const changeGod = (nextModel: string) => {
      const cur = c.store.get("project", p.id)!
      const prev = cur.models.god
      const saved = c.store.save("project", { ...cur, models: { ...cur.models, god: nextModel } })
      god.godModelChanged(saved, prev, nextModel)
    }
    changeGod("antigravity/gemini-4-neon:low")
    changeGod("claudeAgent/claude-opus-5-6:medium")
    const modelLines1 = c.store.all("message").filter(m => m.project === p.id && !m.room && m.id.startsWith("model-"))
    need(modelLines1.length === 1 && modelLines1[0]!.text === "From your next message on I think with Claude Opus 5.6, medium.",
      `Expected 1 collapsed model line, got ${JSON.stringify(modelLines1)}`)

    const n1b = god.wish(c.store.get("project", p.id)!, { text: "Same model after change back" })
    await c.waitUntil("turn 2 finishes", () => c.store.get("message", n1b.id)?.note === "done" && seen.length === 2)
    need(seen[1]!.thread === firstThread && seen[1]!.turn === 2 && seen[1]!.message.startsWith("New notes, and the state now."),
      `Change back before next message must reuse thread via godOn: ${JSON.stringify(seen[1])}`)
    need(c.store.get("project", p.id)!.god?.server === firstServer, "God must stay on its server.")

    // Change twice before next message -> only last line remains, next turn uses new model & level on same server.
    changeGod("opencode/zai-coding-plan/glm-5.4:low")
    changeGod("antigravity/gemini-4-neon:high")
    const modelLines2 = c.store.all("message").filter(m => m.project === p.id && !m.room && m.id.startsWith("model-"))
    need(modelLines2.length === 2 && modelLines2.some(m => m.text === "From your next message on I think with Gemini Neon, high.") && !modelLines2.some(m => m.text.includes("GLM-5.4")),
      `Expected collapsed Gemini Neon line after n1b, got ${JSON.stringify(modelLines2)}`)

    const n2 = god.wish(c.store.get("project", p.id)!, { text: "Second question with Neon" })
    await c.waitUntil("turn 3 finishes", () => c.store.get("message", n2.id)?.note === "done" && seen.length === 3)
    need(seen[2]!.model === "antigravity/gemini-4-neon:high", `Expected Gemini Neon high, got ${seen[2]!.model}`)
    need(c.store.get("project", p.id)!.god?.server === firstServer, "God must stay on its old server when allowed and able.")
    need(c.store.get("project", p.id)!.god?.thread === firstThread, "God should reuse thread when configure succeeds.")
    need(c.store.get("project", p.id)!.memory?.some(m => m.id === "mem-keep"), "God memory must stay.")
    need(!!c.store.get("quest", existingQuest.id), "Workspace quests must stay.")

    // Change during a running turn -> old turn finishes with old model and its answer counts; next message uses new model.
    slowTurn = true
    const n3 = god.wish(c.store.get("project", p.id)!, { text: "Slow turn question" })
    await c.waitUntil("slow turn started", () => seen.length === 4 && (c.store.get("project", p.id)?.reading?.includes(n3.id) ?? false))
    const midProj = c.store.get("project", p.id)!
    need(midProj.god?.model === "antigravity/gemini-4-neon:high" && !midProj.god.ended, "Slow turn should still be running with Neon.")

    changeGod("codex/gpt-6.3-astra:xhigh")
    const midLine = c.store.all("message").filter(m => m.project === p.id && !m.room && m.id.startsWith("model-")).find(m => m.text.includes("GPT-6.3 Astra"))
    need(midLine?.text === "From your next message on I think with GPT-6.3 Astra, very high.", `Unexpected mid-turn notice: ${midLine?.text}`)

    const tag3 = n3.id.slice(-6)
    finishFakeThread(midProj.god!.thread, json({ reply: "Mid-turn answer still counts.", asks: false, notes: [{ id: tag3, became: "answer" }], quests: [], steer: [], remember: [], tell: [] }))
    await c.waitUntil("slow turn answer applied", () => c.store.get("message", n3.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
    need(c.store.all("message").some(m => m.project === p.id && m.from === "god" && m.text === "Mid-turn answer still counts."),
      "Answer of the turn under way must be used.")

    const n4 = god.wish(c.store.get("project", p.id)!, { text: "After mid-turn change" })
    await c.waitUntil("turn 5 finishes", () => c.store.get("message", n4.id)?.note === "done" && seen.length === 5)
    need(seen[4]!.model === "codex/gpt-6.3-astra:xhigh", `Expected codex/gpt-6.3-astra:xhigh after mid-turn change, got ${seen[4]!.model}`)
    need(c.store.get("project", p.id)!.god?.server === firstServer, "God stays on same server across mid-turn model change.")

    // Nightly care suggestion changing the God's model posts the chat line once too.
    const sugMsg = suggestMod.postSuggestion(c.store.get("project", p.id)!, "r-god-sug", 1, {
      key: "model:god:claudeAgent/claude-opus-5-6:high",
      kind: "model",
      tier: "god",
      model: "claudeAgent/claude-opus-5-6:high",
      was: "codex/gpt-6.3-astra:xhigh",
      why: "Opus works well for planning.",
      state: "open",
    })
    suggestMod.answer(sugMsg.id, "do")
    suggestMod.answer(sugMsg.id, "do") // idempotent second click
    const sugLines = c.store.all("message").filter(m => m.project === p.id && !m.room && m.id.startsWith("model-") && m.text.includes("Claude Opus 5.6, high"))
    need(sugLines.length === 1 && sugLines[0]!.text === "From your next message on I think with Claude Opus 5.6, high.",
      `Suggestion must post God model notice once, got ${JSON.stringify(sugLines)}`)
  })

  await scenario("model: God provider refuses configure starts new thread with chat and settles old", async c => {
    await catalogMod.refreshModels()
    const p = c.project({ name: "GodRefuse", models: { ...defaultModels, god: "claudeAgent/claude-opus-5-6:medium" } })
    const seen: { thread: string; model: string; message: string }[] = []
    c.agent(byRole({
      god: t => {
        seen.push({ thread: t.thread, model: t.model, message: t.message })
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({ reply: seen.length === 1 ? "Noted pineapple-42." : "Remembered.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [] })
      },
    }))

    const n1 = god.wish(p, { text: "Remember handshake pineapple-42" })
    await c.waitUntil("first turn done", () => c.store.get("message", n1.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
    const oldGod = c.store.get("project", p.id)!.god!
    refuseConfigure(oldGod.thread)

    const cur = c.store.get("project", p.id)!
    const saved = c.store.save("project", { ...cur, models: { ...cur.models, god: "antigravity/gemini-4-neon:high" } })
    god.godModelChanged(saved, cur.models.god, "antigravity/gemini-4-neon:high")

    const n2 = god.wish(saved, { text: "What was our handshake?" })
    await c.waitUntil("second turn done", () => c.store.get("message", n2.id)?.note === "done" && seen.length === 2)
    const newGod = c.store.get("project", p.id)!.god!
    need(newGod.server === oldGod.server, "God must stay on its old server when that server can run the new model.")
    need(newGod.thread !== oldGod.thread, "Refused configure must start a new God thread.")
    need(readFakeThread(oldGod.thread)?.settled === true, "Old God thread must be settled.")
    need(seen[1]!.model === "antigravity/gemini-4-neon:high", `Expected new model on new thread, got ${seen[1]!.model}`)
    need(seen[1]!.message.includes("pineapple-42") && seen[1]!.message.includes("Noted pineapple-42."),
      `Chat history must travel to the new God thread:\n${seen[1]!.message}`)
  })

  await scenario("model: room God follows model change at next message with no line in the room", async c => {
    await catalogMod.refreshModels()
    const p = c.project({ name: "RoomGodModel", models: { ...defaultModels, god: "claudeAgent/claude-opus-5-6:medium" } })
    const room = c.store.save("room", { id: c.store.newId(), name: "Lounge", owner: "owner", members: ["owner", "guest-1"], gods: [p.id], at: Date.now() })
    const seen: { thread: string; model: string }[] = []
    c.agent(byRole({
      god: t => {
        seen.push({ thread: t.thread, model: t.model })
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({ reply: `Room reply from ${t.model}`, asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [] })
      },
    }))

    const r1 = god.wish(p, { text: "Hello in room", room: room.id })
    await c.waitUntil("room turn 1 done", () => c.store.get("message", r1.id)?.note === "done" && !!c.store.get("project", p.id)?.halls?.[room.id]?.ended)
    need(seen[0]!.model === "claudeAgent/claude-opus-5-6:medium", `Expected initial room model, got ${seen[0]!.model}`)

    const cur = c.store.get("project", p.id)!
    const saved = c.store.save("project", { ...cur, models: { ...cur.models, god: "antigravity/gemini-4-neon:high" } })
    god.godModelChanged(saved, cur.models.god, "antigravity/gemini-4-neon:high")

    need(c.store.all("message").some(m => m.project === p.id && !m.room && m.id.startsWith("model-")), "Workspace own chat must get the model line.")
    need(!c.store.all("message").some(m => m.room === room.id && m.id.startsWith("model-")), "Room must NEVER get a model-change line.")

    const r2 = god.wish(saved, { text: "Second message in room", room: room.id })
    await c.waitUntil("room turn 2 done", () => c.store.get("message", r2.id)?.note === "done" && seen.length === 2)
    need(seen[1]!.model === "antigravity/gemini-4-neon:high", `Room God must use new model on next message, got ${seen[1]!.model}`)
    need(c.store.get("project", p.id)!.halls?.[room.id]?.model === "antigravity/gemini-4-neon:high", "halls[room] must record new model.")
    need(!c.store.all("message").some(m => m.room === room.id && m.id.startsWith("model-")), "Room must still have no model line.")
  })

  await scenario("model: two servers with different models route work and wait without renting when none has it", async c => {
    for (const id of SERVERS) {
      const s = c.store.get("server", id)!
      c.store.save("server", { ...s, ssh: id })
      c.store.show("server", { ...s, ssh: id, load: freshLoad() })
    }
    serverCapabilities = {
      alpha: {
        providers: [
          { providerInstanceId: "claudeAgent", driverKind: "claudeAgent", canRunChildTask: true, constraints: [], models: [
            { id: "claude-opus-5-6", label: "Claude Opus 5.6", favorite: true, options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }] },
            { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", options: [{ id: "effort", values: ["low", "medium", "high"], default: "low" }] },
          ] },
          { providerInstanceId: "antigravity", driverKind: "antigravity", canRunChildTask: true, constraints: [], models: [
            { id: "gemini-4-neon", label: "Gemini Neon", favorite: true, options: [{ id: "thought_level", values: ["low", "medium", "high", "xhigh"], default: "high" }] },
          ] },
          { providerInstanceId: "codex", driverKind: "codex", canRunChildTask: false, constraints: ["Codex CLI is not signed in."], models: [] },
        ],
      },
      beta: {
        providers: [
          { providerInstanceId: "claudeAgent", driverKind: "claudeAgent", canRunChildTask: true, constraints: [], models: [
            { id: "claude-opus-5-6", label: "Claude Opus 5.6", favorite: true, options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }] },
            { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", options: [{ id: "effort", values: ["low", "medium", "high"], default: "low" }] },
          ] },
          { providerInstanceId: "codex", driverKind: "codex", canRunChildTask: true, constraints: [], models: [
            { id: "gpt-6.3-astra", options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }] },
          ] },
        ],
      },
    }
    await catalogMod.refreshModels()
    need(!catalogMod.canRun("alpha", "codex/gpt-6.3-astra:high") && catalogMod.canRun("beta", "codex/gpt-6.3-astra:high"), "Only beta can run codex.")
    need(catalogMod.canRun("alpha", "antigravity/gemini-4-neon:high") && !catalogMod.canRun("beta", "antigravity/gemini-4-neon:high"), "Only alpha can run antigravity.")

    // Part A: party (codex) must run on beta, judge (antigravity) must run on alpha.
    const p = c.project({
      push: "alone",
      models: {
        god: "antigravity/gemini-4-neon:high",
        leader: "claudeAgent/claude-opus-5-6:high",
        party: "codex/gpt-6.3-astra:high",
        judge: "antigravity/gemini-4-neon:high",
        helper: "claudeAgent/claude-haiku-5-5:low",
      },
    })
    c.agent(byRole({
      leader: json({
        summary: "Write route.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write route", brief: "Create route.txt", role: "builder", done_means: "route.txt exists", files: ["route.txt"], after: [] }],
        tests: ["route.txt exists"],
        ask: false,
      }),
      builder: t => {
        t.write("route.txt", "routed\n")
        t.ship("Add route.txt")
        return json({ done: true, summary: "Created route.txt", checks: [{ what: "read", passed: true, saw: "routed" }] })
      },
      check: passCheck,
      judge: json({ passed: true, built: "Created route.txt.", evidence: ["route.txt exists"], problems: [] }),
      god: t => {
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({ reply: "ok", asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [] })
      },
    }))
    const q = c.post(p, { title: "Route by model", goal: "route.txt exists" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    const tasks = c.tasks(q.id)
    need(tasks[0]?.run?.server === "beta" && tasks[0]?.run?.model === "codex/gpt-6.3-astra:high",
      `Builder must run codex on beta, got ${JSON.stringify(tasks[0]?.run)}`)
    need(done.judge?.server === "alpha" && done.judge?.model === "antigravity/gemini-4-neon:high",
      `Judge must run antigravity on alpha, got ${JSON.stringify(done.judge)}`)

    // Part B: God moves from alpha to beta when new model is only on beta, and settles old thread.
    const g1 = god.wish(p, { text: "God on alpha first" })
    await c.waitUntil("God turn 1 on alpha", () => c.store.get("message", g1.id)?.note === "done" && !!c.store.get("project", p.id)?.god?.ended)
    const oldGod = c.store.get("project", p.id)!.god!
    need(oldGod.server === "alpha", `Expected God on alpha, got ${oldGod.server}`)
    const pMoved = c.store.save("project", { ...c.store.get("project", p.id)!, models: { ...p.models, god: "codex/gpt-6.3-astra:high" } })
    const g2 = god.wish(pMoved, { text: "God moves to beta" })
    await c.waitUntil("God turn 2 on beta", () => c.store.get("message", g2.id)?.note === "done" && c.store.get("project", p.id)?.god?.server === "beta")
    need(readFakeThread(oldGod.thread)?.settled === true, "Old God thread left on alpha must be settled.")

    // Part C: workspace allows servers, none can run the model -> plain owner wait, NO renting!
    const pOnlyAlpha = c.project({ rule: "only", servers: ["alpha"], models: { ...defaultModels, leader: "codex/gpt-6.3-astra:high" } })
    serversMod.forgetWaiting(pOnlyAlpha.id)
    const qNone1 = c.post(pOnlyAlpha, { title: "Missing on allowed server", goal: "never starts" })
    const w1 = await c.waitFor(qNone1.id, x => !!x.why && x.why.includes("No server that this workspace may use has"))
    need(w1.why === "No server that this workspace may use has GPT-6.3 Astra. Choose another one in the settings.", `Unexpected wait reason: ${w1.why}`)
    need(w1.events?.some(e => e.what === "waits" && e.cause === "owner"), `Wait must have cause='owner', got ${JSON.stringify(w1.events)}`)
    need(!serversMod.wanting().projects.includes(pOnlyAlpha.id), "Missing model on allowed server must NOT request a rented machine.")
    c.act(w1, "stop")

    const pAnyMissing = c.project({ rule: "any", models: { ...defaultModels, leader: "claudeAgent/claude-missing-9:high" } })
    serversMod.forgetWaiting(pAnyMissing.id)
    const qNone2 = c.post(pAnyMissing, { title: "Missing on all servers", goal: "never starts" })
    const w2 = await c.waitFor(qNone2.id, x => !!x.why && x.why.includes("No server that this workspace may use has"))
    need(w2.why === "No server that this workspace may use has Claude Missing 9. Choose another one in the settings.", `Unexpected wait reason: ${w2.why}`)
    need(w2.events?.some(e => e.what === "waits" && e.cause === "owner"), `Wait must have cause='owner', got ${JSON.stringify(w2.events)}`)
    need(!serversMod.wanting().projects.includes(pAnyMissing.id), "Missing model across all servers must NOT request a rented machine.")
    c.act(w2, "stop")
  })

  await scenario("model: quest own model overrides Leader, can be taken back, and answers a limit wait", async c => {
    await catalogMod.refreshModels()
    const sonnet = "claudeAgent/claude-sonnet-5-5:medium"
    const neon = "antigravity/gemini-4-neon:high"
    const glm = "opencode/zai-coding-plan/glm-5.4:high"
    const p = c.project({ push: "alone", fallback: "ask", allowed: { party: [sonnet] } })
    const builderModels: string[] = []
    let releaseT1!: () => void
    const t1Hold = new Promise<void>(r => { releaseT1 = r })
    let t1Started = false

    c.agent(byRole({
      leader: json({
        summary: "Two sequential tasks naming sonnet.",
        hard: 1,
        tasks: [
          { n: 1, title: "Part one", brief: "Write one.txt", role: "builder", model: sonnet, done_means: "one.txt exists", files: ["one.txt"], after: [] },
          { n: 2, title: "Part two", brief: "Write two.txt", role: "builder", model: sonnet, done_means: "two.txt exists", files: ["two.txt"], after: [1] },
        ],
        tests: ["one.txt and two.txt exist"],
        ask: false,
      }),
      builder: async t => {
        builderModels.push(t.model)
        if (t.title.includes("Part one")) {
          t1Started = true
          await t1Hold
          t.write("one.txt", "1\n")
          t.ship("Add one.txt")
          return json({ done: true, summary: "Wrote one.txt", checks: [{ what: "ok", passed: true, saw: "1" }] })
        }
        t.write("two.txt", "2\n")
        t.ship("Add two.txt")
        return json({ done: true, summary: "Wrote two.txt", checks: [{ what: "ok", passed: true, saw: "2" }] })
      },
      check: passCheck,
      judge: json({ passed: true, built: "Wrote both files.", evidence: ["both exist"], problems: [] }),
    }))

    const q = c.post(p, { title: "Own model over Leader", goal: "one.txt and two.txt exist" })
    // Set quest's own party model (NOT in workspace allowed list!) before builders run.
    quests.setQuestModel(q, "party", neon)
    await c.waitUntil("T1 started with own model", () => t1Started)
    // Take own model back while T1 is running: T1 keeps going, T2 falls back to Leader's choice (sonnet).
    quests.setQuestModel(q, "party", null)
    releaseT1()
    const done1 = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(builderModels.length === 2 && builderModels[0] === neon && builderModels[1] === sonnet,
      `Expected T1=${neon} (own over Leader), T2=${sonnet} (after null), got ${JSON.stringify(builderModels)}`)
    let finishedErr = ""
    try { quests.setQuestModel(done1, "party", neon) } catch (e) { finishedErr = e instanceof Error ? e.message : String(e) }
    need(finishedErr.includes("finished"), `Finished quest must refuse quest.model, got: ${finishedErr}`)

    // Part B: quest.model answers a limit wait (q.wants) and resumes with the chosen model (even outside allowed).
    try {
      const p2 = c.project({ push: "alone", fallback: "ask", models: { ...defaultModels, judge: neon }, allowed: { party: [sonnet] } })
      const limModels: string[] = []
      c.agent(byRole({
        leader: json({
          summary: "Write ans.txt.",
          hard: 1,
          tasks: [{ n: 1, title: "Write ans", brief: "Write ans.txt", role: "builder", done_means: "ans.txt exists", files: ["ans.txt"], after: [] }],
          tests: ["ans.txt exists"],
          ask: false,
        }),
        builder: [
          t => {
            limModels.push(t.model)
            return { text: "usage limit reached (429)", status: "failed" }
          },
          t => {
            limModels.push(t.model)
            t.write("ans.txt", "answered\n")
            t.ship("Add ans.txt")
            return json({ done: true, summary: "Wrote ans.txt", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          },
        ],
        check: passCheck,
        judge: json({ passed: true, built: "Wrote ans.txt.", evidence: ["ok"], problems: [] }),
      }))
      const q2 = c.post(p2, { title: "Own answers limit", goal: "ans.txt exists" })
      const waitingQ = await c.waitFor(q2.id, x => x.wants?.tier === "party")
      quests.setQuestModel(waitingQ, "party", glm)
      const cleared = c.store.get("quest", q2.id)!
      need(!cleared.wants && !cleared.why && cleared.own?.party === glm, `quest.model must clear matching wants/why: ${JSON.stringify(cleared)}`)
      await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
      need(limModels.length === 2 && limModels[0] === defaultModels.party && limModels[1] === glm,
        `Expected limit recovery with quest own model ${glm}, got ${JSON.stringify(limModels)}`)
    } finally {
      models.clearLimits()
    }
  })

  await scenario("model: limit of one level counts for all other levels and server limits do not stop pick", async c => {
    try {
      // Stored old entry with a level keeps working across all levels of that model.
      const future = Date.now() + 600_000
      const curSet = c.store.get("settings", "main") ?? { id: "main" as const, rent: { on: false, most: 0, day_usd: 0, month_usd: 0, cpu: 4, memory_gb: 8, disk_gb: 20, idle_min: 10, delete_days: 3 } }
      c.store.save("settings", { ...curSet, limits: [{ model: "claudeAgent/claude-opus-5-6:high", until: future }] })
      const pCheck = c.project({
        fallback: "ask",
        models: { ...defaultModels, party: "claudeAgent/claude-opus-5-6:medium" },
        allowed: { party: ["claudeAgent/claude-opus-5-6:low", "claudeAgent/claude-sonnet-5-5:medium"] },
      })
      const askWait = models.pick(pCheck, "party")
      need("wait" in askWait && askWait.wants?.models.length === 1 && askWait.wants.models[0]!.model === "claudeAgent/claude-sonnet-5-5:medium",
        `Choice list must exclude other levels of the limited model, got ${JSON.stringify(askWait)}`)
      const autoPick = models.pick({ ...pCheck, fallback: "auto" }, "party")
      need("model" in autoPick && autoPick.model === "claudeAgent/claude-sonnet-5-5:medium",
        `Auto fallback must skip opus:low when opus:high is limited, got ${JSON.stringify(autoPick)}`)
      models.clearLimits()

      // Server-reported limits in catalog do NOT stop pick().
      writeFileSync(limitsDataFile, JSON.stringify({
        readAt: new Date().toISOString(),
        cached: false,
        accounts: [{ driver: "claudeAgent", limits: { windows: [{ id: "session", usedPercent: 100, resetsAt: new Date(future).toISOString() }] } }],
      }))
      await catalogMod.refreshModels()
      const cat = catalogMod.modelList()
      need(cat.models.find(m => m.key === "claudeAgent/claude-opus-5-6")?.servers.some(s => !!s.until), "Catalog should report server limit.")
      const stillPicked = models.pick(pCheck, "party")
      need("model" in stillPicked && stillPicked.model === "claudeAgent/claude-opus-5-6:medium",
        `Server-reported limits must NOT stop pick(), got ${JSON.stringify(stillPicked)}`)

      // End-to-end quest: hitting 429 on opus:high skips opus:medium and runs sonnet:medium.
      const pRun = c.project({
        push: "alone",
        fallback: "auto",
        models: { ...defaultModels, party: "claudeAgent/claude-opus-5-6:high", judge: "antigravity/gemini-4-neon:high" },
        allowed: { party: ["claudeAgent/claude-opus-5-6:medium", "claudeAgent/claude-sonnet-5-5:medium"] },
      })
      const gotModels: string[] = []
      c.agent(byRole({
        leader: json({
          summary: "Write lv.txt.",
          hard: 1,
          tasks: [{ n: 1, title: "Write lv", brief: "Write lv.txt", role: "builder", done_means: "lv.txt exists", files: ["lv.txt"], after: [] }],
          tests: ["lv.txt exists"],
          ask: false,
        }),
        builder: [
          t => {
            gotModels.push(t.model)
            return { text: "rate limit exceeded (429)", status: "failed" }
          },
          t => {
            gotModels.push(t.model)
            t.write("lv.txt", "ok\n")
            t.ship("Add lv.txt")
            return json({ done: true, summary: "Done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          },
        ],
        check: passCheck,
        judge: json({ passed: true, built: "Wrote lv.txt.", evidence: ["ok"], problems: [] }),
      }))
      const q = c.post(pRun, { title: "Cross-level limit", goal: "lv.txt exists" })
      await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
      need(gotModels.length === 2 && gotModels[0] === "claudeAgent/claude-opus-5-6:high" && gotModels[1] === "claudeAgent/claude-sonnet-5-5:medium",
        `Expected fallback to skip opus:medium and use sonnet:medium, got ${JSON.stringify(gotModels)}`)
    } finally {
      models.clearLimits()
    }
  })

  await scenario("model: old typed value unknown to every catalog still starts and delivers", async c => {
    await catalogMod.refreshModels()
    const oldTyped = "legacyProv/old-typed-model:high"
    need(catalogMod.canRun("alpha", oldTyped), "Unknown provider must be allowed to run.")
    const p = c.project({
      push: "alone",
      models: { ...defaultModels, god: oldTyped, party: oldTyped },
    })
    const seenModels: string[] = []
    c.agent(byRole({
      god: t => {
        seenModels.push(`god:${t.model}`)
        const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
        return json({ reply: "Old model works.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [], steer: [], remember: [], tell: [] })
      },
      leader: json({
        summary: "Write legacy.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write legacy", brief: "Write legacy.txt", role: "builder", done_means: "legacy.txt exists", files: ["legacy.txt"], after: [] }],
        tests: ["legacy.txt exists"],
        ask: false,
      }),
      builder: t => {
        seenModels.push(`party:${t.model}`)
        t.write("legacy.txt", "legacy\n")
        t.ship("Add legacy.txt")
        return json({ done: true, summary: "Done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, built: "Wrote legacy.txt.", evidence: ["ok"], problems: [] }),
    }))
    const n = god.wish(p, { text: "Say hi with old model" })
    await c.waitUntil("God turn with old model done", () => c.store.get("message", n.id)?.note === "done")
    const q = c.post(p, { title: "Old typed model", goal: "legacy.txt exists" })
    await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(seenModels.includes(`god:${oldTyped}`) && seenModels.includes(`party:${oldTyped}`),
      `Unknown old typed model must arrive intact, got ${JSON.stringify(seenModels)}`)
  })

  await scenario("a stuck quest holds overlapping quests until Start anyway or Try again", async c => {
    const shared = [
      "src/main.ts", "src/prompts.ts", "src/quests.ts", "src/types.ts", "src/web/questpage.tsx",
      "deploy/trial.ts", "deploy/smoke.ts",
    ]
    const plan1Files = [...shared, ...Array.from({ length: 29 }, (_, i) => `src/q11-only-${i}.ts`)]
    const plan2Files = [...shared, "src/q12-only-1.ts", "src/q12-only-2.ts"]
    need(plan1Files.length === 36 && plan2Files.length === 9, "Expected 36 and 9 files.")

    const runStuckCase = async (mode: "anyway" | "retry") => {
      const p = c.project({ push: "alone" }, { "src/quests.ts": "v0\n", "src/q12-only-1.ts": "v0\n" })
      let failQ1Judge = true
      let q1StuckYet = false
      let q2BuilderStarted = false
      let q2SawQ1 = false

      c.agent(byRole({
        leader: t => {
          const isFirst = t.message.includes(`First stuck (${mode})`)
          return json({
            summary: isFirst ? "First quest plan with 36 files." : "Second quest plan with 9 files.",
            hard: 2,
            tasks: [{
              n: 1,
              title: isFirst ? `Q11 build (${mode})` : `Q12 build (${mode})`,
              brief: isFirst ? "Edit src/quests.ts" : "Edit src/q12-only-1.ts",
              role: "builder",
              done_means: "File updated",
              files: isFirst ? plan1Files : plan2Files,
              after: [],
            }],
            tests: ["Files updated"],
            ask: false,
          })
        },
        builder: t => {
          if (t.title.includes(`Q11 build (${mode})`)) {
            t.write("src/quests.ts", `from-q11-${mode}\n`)
            t.ship(`Q11 ${mode}`)
            return json({ done: true, summary: "Q11 updated src/quests.ts", checks: [{ what: "cat src/quests.ts", passed: true, saw: mode }] })
          }
          q2BuilderStarted = true
          q2SawQ1 = readFileSync(join(t.worktree, "src/quests.ts"), "utf8") === `from-q11-${mode}\n`
          t.write("src/q12-only-1.ts", `from-q12-${mode}\n`)
          t.ship(`Q12 ${mode}`)
          return json({ done: true, summary: "Q12 updated src/q12-only-1.ts", checks: [{ what: "cat src/q12-only-1.ts", passed: true, saw: mode }] })
        },
        check: passCheck,
        judge: t => {
          if (failQ1Judge && t.title.includes(`First stuck (${mode})`) || (failQ1Judge && !q1StuckYet && t.message.includes(`First stuck (${mode})`))) {
            return "unusable judge answer without json"
          }
          return json({ passed: true, evidence: ["checked"], problems: [] })
        },
      }))

      const q1 = c.post(p, { title: `First stuck (${mode})`, goal: `First stuck (${mode}) updates src/quests.ts` })
      const q1Stuck = await c.waitFor(q1.id, x => x.state === "stuck", 45_000)
      q1StuckYet = true
      need(!q1Stuck.pushed, "Stuck Q1 must not have pushed set.")

      const q2 = c.post(p, { title: `Second waiting (${mode})`, goal: `Second waiting (${mode}) updates src/q12-only-1.ts` })
      const waiting = await c.waitFor(q2.id, x => x.state === "working" && !!x.behind?.includes(q1.n) && !!x.behindStuck?.includes(q1.n))
      need(waiting.why === `Comes after quest ${q1.n}: both change src/main.ts and 4 more.`, `Unexpected stuck behind why: ${waiting.why}`)
      need(!q2BuilderStarted, `${mode}: Q2 must not start while Q1 is stuck.`)

      const st = statusMod.say(waiting, c.tasks(q2.id), { title: n => c.store.all("quest").find(o => o.project === p.id && o.n === n)?.title })
      need(st.now === `Comes after quest ${q1.n}, which is stuck.`, `Unexpected stuck status now: ${st.now}`)
      need(st.you.includes(`Help quest ${q1.n}`) && st.you.includes(`First stuck (${mode})`) && st.you.includes("Start anyway"), `Unexpected stuck status you: ${st.you}`)
      need(st.act?.what === "anyway" && st.act.label === "Start anyway", `Expected Start anyway action, got ${JSON.stringify(st.act)}`)

      let extraSaves = 0
      const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.id === q2.id) extraSaves++ })
      for (let i = 0; i < 5; i++) { quests.tick(); await Bun.sleep(25) }
      off()
      need(extraSaves === 0, `${mode}: expected 0 saves while waiting behind stuck quest, saw ${extraSaves}.`)
      need(!q2BuilderStarted, `${mode}: Q2 must still not start over several ticks.`)

      if (mode === "anyway") {
        c.act(waiting, "anyway")
        const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
        need(q2BuilderStarted && !done2.behind?.length && !done2.behindStuck?.length, "Start anyway must free Q2 and clear behind/behindStuck.")
        failQ1Judge = false
        c.act(q1Stuck, "again")
        await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      } else {
        failQ1Judge = false
        c.act(q1Stuck, "again")
        await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
        const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
        need(q2SawQ1, "After Q1 is tried again and delivered, Q2 must start from main containing Q1's change.")
        need(!done2.behind?.length && !done2.behindStuck?.length, "Q2 must clear behind and behindStuck after delivery.")
      }
    }

    await runStuckCase("anyway")
    await runStuckCase("retry")

    // Stuck with `pushed` set (live site timed out) holds nobody.
    {
      let liveCommit = "0000000000000000000000000000000000000000"
      c.probe.running = async () => ({ ok: true, commit: liveCommit })
      quests.liveTiming.pollMs = 20
      quests.liveTiming.waitMs = 100
      const p = c.project({ push: "alone", live: "http://trial.invalid/commit" }, { "src/quests.ts": "v0\n", "src/q12-only-1.ts": "v0\n" })
      let q2Started = false
      c.agent(byRole({
        leader: t => {
          const isFirst = t.message.includes("Pushed stuck first")
          return json({
            summary: isFirst ? "Pushed stuck first." : "After pushed stuck.",
            hard: 2,
            tasks: [{ n: 1, title: isFirst ? "Pushed first" : "After pushed", brief: "Edit file", role: "builder", done_means: "ok", files: isFirst ? plan1Files : plan2Files, after: [] }],
            tests: ["ok"],
            ask: false,
          })
        },
        builder: t => {
          if (t.title.includes("Pushed first")) {
            t.write("src/quests.ts", "pushed-v1\n")
            t.ship("pushed v1")
            return json({ done: true, summary: "Wrote pushed-v1", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          }
          q2Started = true
          t.write("src/q12-only-1.ts", "after-pushed\n")
          t.ship("after pushed")
          return json({ done: true, summary: "Wrote after-pushed", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))
      const q1 = c.post(p, { title: "Pushed stuck first", goal: "Pushed stuck first edits src/quests.ts" })
      const q1Stuck = await c.waitFor(q1.id, x => x.state === "stuck" && !!x.pushed, 45_000)
      const q2 = c.post(p, { title: "After pushed stuck", goal: "After pushed stuck edits src/q12-only-1.ts" })
      await c.waitUntil("Q2 starts without waiting behind pushed-stuck Q1", () => q2Started)
      quests.liveTiming.waitMs = 30_000
      c.probe.running = async () => ({ ok: true, commit: c.mainCommit(p) })
      await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      c.act(q1Stuck, "again")
      await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    }
  })

  await scenario("16 shared files wait, 3 past position 50 wait, and ignored or trivial plans do not", async c => {
    // 1. Quests 14 and 15: 16 shared files in plans of 40 and 45 -> later waits.
    {
      const shared16 = Array.from({ length: 16 }, (_, i) => `src/shared-${i}.ts`)
      const plan40 = [...shared16, ...Array.from({ length: 24 }, (_, i) => `src/q14-${i}.ts`)]
      const plan45 = [...shared16, ...Array.from({ length: 29 }, (_, i) => `src/q15-${i}.ts`)]
      const p = c.project({ push: "alone" }, { "src/shared-0.ts": "0\n" })
      let release14!: () => void
      const gate14 = new Promise<void>(r => { release14 = r })
      let q14Started = false, q15Started = false
      c.agent(byRole({
        leader: t => {
          const is14 = t.message.includes("Quest 14 plan")
          return json({
            summary: is14 ? "40 files." : "45 files.",
            hard: 2,
            tasks: [{ n: 1, title: is14 ? "T14" : "T15", brief: "Edit", role: "builder", done_means: "ok", files: is14 ? plan40 : plan45, after: [] }],
            tests: ["ok"],
            ask: false,
          })
        },
        builder: async t => {
          if (t.title.includes("T14")) {
            q14Started = true
            await gate14
            t.write("src/shared-0.ts", "14\n")
            t.ship("q14")
            return json({ done: true, summary: "q14 done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          }
          q15Started = true
          t.write("src/q15-0.ts", "15\n")
          t.ship("q15")
          return json({ done: true, summary: "q15 done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))
      const q14 = c.post(p, { title: "Quest 14 plan", goal: "Quest 14 plan of 40 files" })
      await c.waitUntil("Q14 starts", () => q14Started && c.store.get("quest", q14.id)?.ready !== undefined)
      const q15 = c.post(p, { title: "Quest 15 plan", goal: "Quest 15 plan of 45 files" })
      const w15 = await c.waitFor(q15.id, x => x.state === "working" && !!x.behind?.includes(q14.n))
      need(w15.why === `Comes after quest ${q14.n}: both change src/shared-0.ts and 15 more.`, `Unexpected Q15 why: ${w15.why}`)
      need(!q15Started, "Q15 must wait behind Q14 when sharing 16 of 40/45 files.")
      release14()
      await c.waitFor(q14.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      await c.waitFor(q15.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    }

    // 2. 3 shared files past position 50 wait (no 50-file cut in planning() and 200-file task limit in readTasks()).
    {
      const tail3 = ["src/tail-a.ts", "src/tail-b.ts", "src/tail-c.ts"]
      const p58a = [...Array.from({ length: 55 }, (_, i) => `src/a-${i}.ts`), ...tail3]
      const p58b = [...Array.from({ length: 55 }, (_, i) => `src/b-${i}.ts`), ...tail3]
      const p = c.project({ push: "alone" }, { "src/tail-a.ts": "0\n" })
      let releaseA!: () => void
      const gateA = new Promise<void>(r => { releaseA = r })
      let aStarted = false, bStarted = false
      c.agent(byRole({
        leader: t => {
          const isA = t.message.includes("Past50 A")
          return json({
            summary: isA ? "A 58 files." : "B 58 files.",
            hard: 2,
            tasks: [{ n: 1, title: isA ? "Past50-TA" : "Past50-TB", brief: "Edit", role: "builder", done_means: "ok", files: isA ? p58a : p58b, after: [] }],
            tests: ["ok"],
            ask: false,
          })
        },
        builder: async t => {
          if (t.title.includes("Past50-TA")) {
            aStarted = true
            await gateA
            t.write("src/tail-a.ts", "A\n")
            t.ship("past50 A")
            return json({ done: true, summary: "A done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          }
          bStarted = true
          t.write("src/b-0.ts", "B\n")
          t.ship("past50 B")
          return json({ done: true, summary: "B done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))
      const qA = c.post(p, { title: "Past50 A", goal: "Past50 A edits 58 files" })
      await c.waitUntil("Past50 A starts", () => aStarted && c.store.get("quest", qA.id)?.ready !== undefined)
      need((c.store.get("quest", qA.id)?.files?.length ?? 0) === 58, `Expected 58 files stored on Q, got ${c.store.get("quest", qA.id)?.files?.length}`)
      const qB = c.post(p, { title: "Past50 B", goal: "Past50 B edits 58 files" })
      await c.waitFor(qB.id, x => x.state === "working" && !!x.behind?.includes(qA.n))
      need(!bStarted, "3 shared files past position 50 must wait.")
      releaseA()
      await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    }

    // 3. Non-waiting cases: 2 shared of 12, only ignored files shared, and one-task hard:1 (while hard:1 still holds others).
    const runNoWait = async (label: string, filesA: string[], filesB: string[], hardA: number, hardB: number) => {
      const p = c.project({ push: "alone" }, { "src/a0.ts": "0\n", "src/b0.ts": "0\n" })
      let releaseA!: () => void
      const gateA = new Promise<void>(r => { releaseA = r })
      let aStarted = false, bStarted = false
      c.agent(byRole({
        leader: t => {
          const isA = t.message.includes(`NoWait A ${label}`)
          return json({
            summary: label,
            hard: isA ? hardA : hardB,
            tasks: [{ n: 1, title: isA ? `NWA ${label}` : `NWB ${label}`, brief: "Edit", role: "builder", done_means: "ok", files: isA ? filesA : filesB, after: [] }],
            tests: ["ok"],
            ask: false,
          })
        },
        builder: async t => {
          if (t.title.includes(`NWA ${label}`)) {
            aStarted = true
            await gateA
            t.write("src/a0.ts", `${label}-A\n`)
            t.ship(`${label} A`)
            return json({ done: true, summary: "A", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          }
          bStarted = true
          t.write("src/b0.ts", `${label}-B\n`)
          t.ship(`${label} B`)
          return json({ done: true, summary: "B", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))
      const qA = c.post(p, { title: `NoWait A ${label}`, goal: `NoWait A ${label}` })
      await c.waitUntil(`${label} A starts`, () => aStarted && c.store.get("quest", qA.id)?.ready !== undefined)
      const qB = c.post(p, { title: `NoWait B ${label}`, goal: `NoWait B ${label}` })
      await c.waitUntil(`${label} B starts without waiting`, () => bStarted)
      need(c.store.get("quest", qA.id)?.state === "working", `${label}: A must still be running when B starts.`)
      need(!c.store.get("quest", qB.id)?.behind?.length, `${label}: B must not set behind.`)
      releaseA()
      await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    }

    await runNoWait(
      "2-of-12",
      ["src/s1.ts", "src/s2.ts", ...Array.from({ length: 10 }, (_, i) => `src/a-${i}.ts`)],
      ["src/s1.ts", "src/s2.ts", ...Array.from({ length: 10 }, (_, i) => `src/b-${i}.ts`)],
      2, 2,
    )
    await runNoWait(
      "ignored-only",
      ["README.md", "deploy/tests/status.ts", "deploy/trial.ts", "deploy/smoke.ts", "src/x.test.ts", "src/y.spec.ts", "tests/a.ts", "src/__tests__/b.ts", "src/a0.ts"],
      ["README.md", "deploy/tests/status.ts", "deploy/trial.ts", "deploy/smoke.ts", "src/x.test.ts", "src/y.spec.ts", "tests/a.ts", "src/__tests__/b.ts", "src/b0.ts"],
      2, 2,
    )
    await runNoWait(
      "trivial-hard1",
      ["src/s1.ts", "src/s2.ts", "src/s3.ts", "src/s4.ts"],
      ["src/s1.ts", "src/s2.ts", "src/s3.ts", "src/s4.ts"],
      2, 1,
    )

    // Verify a one-task hard:1 quest CAN still hold a later non-trivial quest.
    {
      const s4 = ["src/s1.ts", "src/s2.ts", "src/s3.ts", "src/s4.ts"]
      const p = c.project({ push: "alone" }, { "src/s1.ts": "0\n", "src/s2.ts": "0\n" })
      let releaseA!: () => void
      const gateA = new Promise<void>(r => { releaseA = r })
      let aStarted = false, bStarted = false
      c.agent(byRole({
        leader: t => {
          const isA = t.message.includes("Trivial holder")
          return json({
            summary: isA ? "Trivial." : "Non-trivial.",
            hard: isA ? 1 : 2,
            tasks: [{ n: 1, title: isA ? "TH-A" : "TH-B", brief: "Edit", role: "builder", done_means: "ok", files: s4, after: [] }],
            tests: ["ok"],
            ask: false,
          })
        },
        builder: async t => {
          if (t.title.includes("TH-A")) {
            aStarted = true
            await gateA
            t.write("src/s1.ts", "1\n")
            t.ship("th a")
            return json({ done: true, summary: "A", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          }
          bStarted = true
          t.write("src/s2.ts", "2\n")
          t.ship("th b")
          return json({ done: true, summary: "B", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))
      const qA = c.post(p, { title: "Trivial holder", goal: "Trivial holder hard 1" })
      await c.waitUntil("TH-A starts", () => aStarted && c.store.get("quest", qA.id)?.ready !== undefined)
      const qB = c.post(p, { title: "Held by trivial", goal: "Held by trivial hard 2" })
      await c.waitFor(qB.id, x => x.state === "working" && !!x.behind?.includes(qA.n))
      need(!bStarted, "A hard:1 quest must still hold later non-trivial quests.")
      releaseA()
      await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    }
  })

  await scenario("a wish that builds on an open quest waits before planning until it lands or anyway", async c => {
    // 1. "Build on quest N" waits before planning; once N lands, Leader's checkout has N's change.
    {
      const p = c.project({ push: "alone" }, { "base.txt": "v0\n" })
      let release1!: () => void
      const gate1 = new Promise<void>(r => { release1 = r })
      let q1BuilderStarted = false, q2LeaderStarted = false, q2LeaderSawQ1 = false

      c.agent(byRole({
        leader: t => {
          if (t.message.includes("Base quest one")) {
            return json({
              summary: "Base quest writes base.txt.",
              hard: 1,
              tasks: [{ n: 1, title: "Write base", brief: "Write from-q1 to base.txt", role: "builder", done_means: "ok", files: ["base.txt"], after: [] }],
              tests: ["ok"],
              ask: false,
            })
          }
          q2LeaderStarted = true
          q2LeaderSawQ1 = readFileSync(join(t.worktree, "base.txt"), "utf8") === "from-q1\n"
          return json({
            summary: "Follow-up builds on base.txt.",
            hard: 1,
            tasks: [{ n: 1, title: "Extend base", brief: "Append from-q2 to base.txt", role: "builder", done_means: "ok", files: ["base.txt"], after: [] }],
            tests: ["ok"],
            ask: false,
          })
        },
        builder: async t => {
          if (t.title.includes("Write base")) {
            q1BuilderStarted = true
            await gate1
            t.write("base.txt", "from-q1\n")
            t.ship("q1 base")
            return json({ done: true, summary: "Wrote from-q1", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          }
          t.write("base.txt", `${readFileSync(join(t.worktree, "base.txt"), "utf8")}from-q2\n`)
          t.ship("q2 extend")
          return json({ done: true, summary: "Appended from-q2", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q1 = c.post(p, { title: "Base quest one", goal: "Base quest one writes base.txt" })
      await c.waitUntil("Q1 builder starts", () => q1BuilderStarted)

      const q2 = c.post(p, { title: "Dependent quest", goal: `Build on quest ${q1.n}: read origin/ichor/q${q1.n} and extend base.txt` })
      const waiting = await c.waitFor(q2.id, x => x.state === "planning" && !!x.behind?.includes(q1.n))
      need(waiting.why === `Comes after quest ${q1.n}, which it builds on.`, `Unexpected builds-on why: ${waiting.why}`)
      need(!waiting.leader && !q2LeaderStarted, "No Leader turn may start while built-on quest is open.")
      need(!(waiting as Kept).waited?.length, "Builds-on wait must not add to waited.")
      const st = statusMod.say(waiting, [], { title: n => c.store.all("quest").find(o => o.project === p.id && o.n === n)?.title })
      need(st.now === `Comes after quest ${q1.n}.` && st.act?.what === "anyway" && statusMod.badge(waiting) === "Waiting", `Unexpected planning behind status: ${JSON.stringify(st)}`)

      let extraSaves = 0
      const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.id === q2.id) extraSaves++ })
      for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(25) }
      off()
      need(extraSaves === 0 && !q2LeaderStarted, `Expected 0 saves and no Leader while waiting before planning, saw saves=${extraSaves} leader=${q2LeaderStarted}.`)

      release1()
      await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      need(q2LeaderStarted && q2LeaderSawQ1, "Leader's checkout must have built-on quest's change.")
      need(!done2.behind?.length && !done2.behindStuck?.length, "behind must clear once delivered.")
      need(c.mainFile(p, "base.txt") === "from-q1\nfrom-q2\n", `Unexpected base.txt on main: ${c.mainFile(p, "base.txt")}`)
    }

    // 2. Start anyway frees a quest waiting before planning (also tests Portuguese phrasing).
    {
      const p = c.project({ push: "alone" }, { "a.txt": "0\n", "b.txt": "0\n" })
      let release1!: () => void
      const gate1 = new Promise<void>(r => { release1 = r })
      let q1Started = false, q2LeaderStarted = false
      c.agent(byRole({
        leader: t => {
          const is1 = t.message.includes("Open base PT")
          if (!is1) q2LeaderStarted = true
          return json({
            summary: is1 ? "Base PT." : "Child PT.",
            hard: 1,
            tasks: [{ n: 1, title: is1 ? "PT1" : "PT2", brief: "Edit", role: "builder", done_means: "ok", files: [is1 ? "a.txt" : "b.txt"], after: [] }],
            tests: ["ok"],
            ask: false,
          })
        },
        builder: async t => {
          if (t.title.includes("PT1")) {
            q1Started = true
            await gate1
            t.write("a.txt", "1\n")
            t.ship("pt1")
            return json({ done: true, summary: "pt1", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          }
          t.write("b.txt", "2\n")
          t.ship("pt2")
          return json({ done: true, summary: "pt2", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))
      const q1 = c.post(p, { title: "Open base PT", goal: "Open base PT writes a.txt" })
      await c.waitUntil("PT1 starts", () => q1Started)
      const q2 = c.post(p, { title: "PT child", goal: `Faz em cima da quest ${q1.n}: escreve b.txt` })
      const waiting = await c.waitFor(q2.id, x => x.state === "planning" && !!x.behind?.includes(q1.n))
      need(!q2LeaderStarted, "PT child must wait before Start anyway.")
      c.act(waiting, "anyway")
      await c.waitUntil("PT child Leader starts after anyway", () => q2LeaderStarted)
      need(c.store.get("quest", q1.id)?.state === "working", "Base quest must still be running when Start anyway runs Leader.")
      release1()
      await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    }

    // 3. Plain mention ("quest N started when quest M got stuck") does not wait.
    {
      const p = c.project({ push: "alone" }, { "m1.txt": "0\n", "m2.txt": "0\n" })
      let release1!: () => void
      const gate1 = new Promise<void>(r => { release1 = r })
      let q1Started = false, q2LeaderStarted = false
      c.agent(byRole({
        leader: t => {
          const is1 = t.message.includes("Mentioned open quest")
          if (!is1) q2LeaderStarted = true
          return json({
            summary: is1 ? "Q1." : "Q2.",
            hard: 1,
            tasks: [{ n: 1, title: is1 ? "M1" : "M2", brief: "Edit", role: "builder", done_means: "ok", files: [is1 ? "m1.txt" : "m2.txt"], after: [] }],
            tests: ["ok"],
            ask: false,
          })
        },
        builder: async t => {
          if (t.title.includes("M1")) {
            q1Started = true
            await gate1
            t.write("m1.txt", "1\n")
            t.ship("m1")
            return json({ done: true, summary: "m1", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          }
          t.write("m2.txt", "2\n")
          t.ship("m2")
          return json({ done: true, summary: "m2", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))
      const q1 = c.post(p, { title: "Mentioned open quest", goal: "Mentioned open quest writes m1.txt" })
      await c.waitUntil("M1 starts", () => q1Started)
      const q2 = c.post(p, { title: "Plain mention", goal: `Seen today: quest ${q1.n} started when quest 1 got stuck; write m2.txt` })
      await c.waitUntil("Plain mention Leader starts immediately", () => q2LeaderStarted)
      need(c.store.get("quest", q1.id)?.state === "working", "Q1 must still be open when plain mention starts.")
      need(!c.store.get("quest", q2.id)?.behind?.length, "Plain mention must not set behind.")
      release1()
      await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    }

    // 4. Plural, articles/extra words, #N alone, upon, depends on, and Portuguese wordings all wait; plain mentions do not.
    {
      const same = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i])
      const checkParse = (goal: string, want: number[], title = "Follow-up") => {
        const got = quests.buildsOnNumbers({ n: 20, title, goal })
        need(same(got, want), `buildsOnNumbers(${JSON.stringify(goal)}) expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`)
      }
      checkParse("Build on quests 1 and 2", [1, 2])
      checkParse("Build on quest 1 and quest 2", [1, 2])
      checkParse("Build on quests 1, 2, and 3", [1, 2, 3])
      checkParse("Build on the quest 1", [1])
      checkParse("builds upon quest 1", [1])
      checkParse("Build on the work of quest 1", [1])
      checkParse("depends on quest 1", [1])
      checkParse("depends upon quests 1 and 2", [1, 2])
      checkParse("build on #1", [1])
      checkParse("build on #1 and #2", [1, 2])
      checkParse("com base na quest 1", [1])
      checkParse("com base nas quests 1 e 2", [1, 2])
      checkParse("com base na quest 1 e na quest 2", [1, 2])
      checkParse("construir sobre a quest 1", [1])
      checkParse("construir sobre as quests 1 e 2", [1, 2])
      checkParse("constrói sobre o trabalho da quest 1", [1])
      checkParse("a partir da quest 1", [1])
      checkParse("a partir das quests 1 e 2", [1, 2])
      checkParse("depende da quest 1", [1])
      checkParse("depende das quests 1 e 2", [1, 2])
      checkParse("em cima das quests 1 e 2", [1, 2])
      checkParse("baseado nas quests 1 e 2", [1, 2])
      checkParse("com base na #1", [1])
      checkParse("a partir da #1", [1])
      checkParse("construir sobre a #1", [1])
      // Plain mentions and non-quest references must NOT wait.
      checkParse("quest 1 got stuck", [])
      checkParse("Seen today: quest 1 started when quest 2 got stuck", [])
      checkParse("nota sobre a quest 1: ela travou", [])
      checkParse("based on issue #1, update the docs", [])
      checkParse("depends on PR #1 and task #2", [])
      checkParse("depends on the network, and quest 1 got stuck", [])
      checkParse("depends on whether quest 1 got stuck", [])
      checkParse("build on 2 columns and 3 rows", [])
      checkParse("quest 1 got stuck", [], "Build on mobile")

      // End-to-end: open q1 and q2; verify all judge wordings wait before planning, and "Build on quests 1 and 2" waits for BOTH to land.
      const p = c.project({ push: "alone" }, { "one.txt": "0\n", "two.txt": "0\n", "both.txt": "0\n" })
      let release1!: () => void, release2!: () => void
      const gate1 = new Promise<void>(r => { release1 = r })
      const gate2 = new Promise<void>(r => { release2 = r })
      let q1Started = false, q2Started = false, qBothLeaderStarted = false, qBothLeaderSawBoth = false
      const unexpectedLeaders: string[] = []

      c.agent(byRole({
        leader: t => {
          if (t.message.includes("Multi base one")) {
            return json({
              summary: "Write one.txt.",
              hard: 1,
              tasks: [{ n: 1, title: "MB1", brief: "Write one.txt", role: "builder", done_means: "ok", files: ["one.txt"], after: [] }],
              tests: ["ok"],
              ask: false,
            })
          }
          if (t.message.includes("Multi base two")) {
            return json({
              summary: "Write two.txt.",
              hard: 1,
              tasks: [{ n: 1, title: "MB2", brief: "Write two.txt", role: "builder", done_means: "ok", files: ["two.txt"], after: [] }],
              tests: ["ok"],
              ask: false,
            })
          }
          if (t.message.includes("Multi follow-up")) {
            qBothLeaderStarted = true
            qBothLeaderSawBoth = readFileSync(join(t.worktree, "one.txt"), "utf8") === "from-1\n"
              && readFileSync(join(t.worktree, "two.txt"), "utf8") === "from-2\n"
            return json({
              summary: "Write both.txt.",
              hard: 1,
              tasks: [{ n: 1, title: "MBBoth", brief: "Write both.txt", role: "builder", done_means: "ok", files: ["both.txt"], after: [] }],
              tests: ["ok"],
              ask: false,
            })
          }
          unexpectedLeaders.push(t.title)
          return json({
            summary: "Unexpected.",
            hard: 1,
            tasks: [{ n: 1, title: "Unexpected", brief: "Noop", role: "builder", done_means: "ok", files: ["both.txt"], after: [] }],
            tests: ["ok"],
            ask: false,
          })
        },
        builder: async t => {
          if (t.title.includes("MB1")) {
            q1Started = true
            await gate1
            t.write("one.txt", "from-1\n")
            t.ship("mb1")
            return json({ done: true, summary: "mb1", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          }
          if (t.title.includes("MB2")) {
            q2Started = true
            await gate2
            t.write("two.txt", "from-2\n")
            t.ship("mb2")
            return json({ done: true, summary: "mb2", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          }
          t.write("both.txt", `${readFileSync(join(t.worktree, "one.txt"), "utf8")}${readFileSync(join(t.worktree, "two.txt"), "utf8")}`)
          t.ship("mbboth")
          return json({ done: true, summary: "mbboth", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q1 = c.post(p, { title: "Multi base one", goal: "Multi base one writes one.txt" })
      const q2 = c.post(p, { title: "Multi base two", goal: "Multi base two writes two.txt" })
      await c.waitUntil("MB1 and MB2 both running", () => q1Started && q2Started)

      const qBoth = c.post(p, { title: "Multi follow-up", goal: `Build on quests ${q1.n} and ${q2.n}: combine one.txt and two.txt` })
      const waitBoth = await c.waitFor(qBoth.id, x => x.state === "planning" && same(x.behind ?? [], [q1.n, q2.n]))
      need(waitBoth.why === `Comes after quests ${q1.n} and ${q2.n}, which it builds on.`, `Unexpected multi builds-on why: ${waitBoth.why}`)
      need(!waitBoth.leader && !qBothLeaderStarted, "Multi follow-up must not start Leader while quests 1 and 2 are open.")

      const probes: [string, number[]][] = [
        [`Build on quest ${q1.n} and quest ${q2.n}`, [q1.n, q2.n]],
        [`Build on the quest ${q1.n}`, [q1.n]],
        [`builds upon quest ${q1.n}`, [q1.n]],
        [`Build on the work of quest ${q1.n}`, [q1.n]],
        [`depends on quest ${q1.n}`, [q1.n]],
        [`build on #${q1.n}`, [q1.n]],
        [`com base na quest ${q1.n}`, [q1.n]],
        [`construir sobre a quest ${q1.n}`, [q1.n]],
        [`a partir da quest ${q1.n}`, [q1.n]],
      ]
      for (const [goal, want] of probes) {
        const qp = c.post(p, { title: `Probe ${goal}`, goal })
        const held = await c.waitFor(qp.id, x => x.state === "planning" && same(x.behind ?? [], want))
        need(!held.leader, `Probe "${goal}" must not start Leader while open quest waits.`)
        c.act(held, "stop")
        await c.waitFor(qp.id, x => x.state === "stopped")
      }
      need(unexpectedLeaders.length === 0, `No probe may start a Leader, saw: ${unexpectedLeaders.join(", ")}`)

      // Release q1 only: qBoth must STILL wait for q2.
      release1()
      await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      const waitSecond = await c.waitFor(qBoth.id, x => x.state === "planning" && same(x.behind ?? [], [q2.n]))
      need(waitSecond.why === `Comes after quest ${q2.n}, which it builds on.`, `Unexpected narrowed why: ${waitSecond.why}`)
      for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(25) }
      need(!qBothLeaderStarted, "Multi follow-up must still wait until quest 2 also lands.")

      // Release q2: now qBoth plans on top of BOTH q1 and q2 and delivers.
      release2()
      await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      await c.waitFor(qBoth.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      need(qBothLeaderStarted && qBothLeaderSawBoth, "Multi follow-up Leader must see both q1 and q2 changes.")
      need(c.mainFile(p, "both.txt") === "from-1\nfrom-2\n", `Unexpected both.txt on main: ${c.mainFile(p, "both.txt")}`)
    }
  })

  await scenario("joining waits for a running repair on the same file but not an unrelated task", async c => {
    // Part 1: a repair runs on src/quests.ts while main brings a conflict in src/quests.ts -> merge task waits until repair finishes.
    {
      const p = c.project({ push: "alone" }, { "src/quests.ts": "base\n" })
      let repairTurn: Turn | undefined
      let repairDone = false, mergeStarted = false, mergeStartedBeforeRepairDone = false
      let judgeCalls = 0
      const order: string[] = []

      c.agent(byRole({
        leader: t => {
          const isOther = t.message.includes("Conflicting main quest")
          return json({
            summary: isOther ? "Other quest edits src/quests.ts." : "Main quest edits src/quests.ts.",
            hard: 1,
            tasks: [{ n: 1, title: isOther ? "Other edit" : "Initial edit", brief: "Edit src/quests.ts", role: "builder", done_means: "ok", files: ["src/quests.ts"], after: [] }],
            tests: ["ok"],
            ask: false,
          })
        },
        builder: t => {
          if (t.title.includes("Other edit")) {
            t.write("src/quests.ts", "from-other-main\n")
            t.ship("other edits src/quests.ts")
            return json({ done: true, summary: "Other updated src/quests.ts", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          }
          t.write("src/quests.ts", "from-initial\n")
          t.ship("initial edit")
          return json({ done: true, summary: "Initial edit", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        },
        check: passCheck,
        repair: t => {
          if (t.title.includes("Bring it together")) {
            mergeStarted = true
            if (!repairDone) mergeStartedBeforeRepairDone = true
            order.push("MERGE")
            t.git("fetch", "-q", "origin")
            try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
            t.write("src/quests.ts", "from-other-main\nfrom-repair\n")
            t.ship("merge keeping repair and main")
            return json({ done: true, summary: "Merged both sides", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          }
          repairTurn = t
          order.push("REPAIR_START")
          return { status: "running", text: "" }
        },
        judge: t => {
          if (t.message.includes("Conflicting main quest")) {
            return json({ passed: true, evidence: ["other ok"], problems: [] })
          }
          judgeCalls++
          if (judgeCalls === 1) {
            return json({ passed: false, evidence: ["round 1"], problems: ["src/quests.ts needs repair"], files: ["src/quests.ts"] })
          }
          return json({ passed: true, evidence: ["round 2 ok"], problems: [] })
        },
      }))

      const qMain = c.post(p, { title: "Main quest repair", goal: "Main quest repair edits src/quests.ts" })
      const repairTask = await c.waitUntil("Repair task is running on src/quests.ts", () =>
        c.tasks(qMain.id).find(t => t.role === "repair" && t.state === "running" && !!t.run))

      // Now another quest lands a conflicting change in src/quests.ts on main while the repair is running.
      const qOther = c.post(p, { title: "Conflicting main quest", goal: "Conflicting main quest edits src/quests.ts" })
      await c.waitFor(qOther.id, x => x.state === "delivered" && !!x.cleaned, 45_000)

      const mergeTask = await c.waitUntil("Merge task created behind running repair", () =>
        c.tasks(qMain.id).find(t => t.title.includes("Bring it together")))
      need(mergeTask.after.includes(repairTask.n), `Merge task must wait for repair #${repairTask.n}, got after=${JSON.stringify(mergeTask.after)}`)
      need(mergeTask.held?.some(h => h.n === repairTask.n && h.file === "src/quests.ts"), `Merge task must record held file, got ${JSON.stringify(mergeTask.held)}`)
      const ts = statusMod.taskSay(mergeTask, c.store.get("quest", qMain.id)!, c.tasks(qMain.id))
      need(ts.waits?.includes(`task ${repairTask.n}`) && ts.waits.includes("src/quests.ts"), `Merge task waits text wrong: ${ts.waits}`)

      for (let i = 0; i < 5; i++) { quests.tick(); await Bun.sleep(25) }
      need(!mergeStarted, "Merge task must not start while repair on src/quests.ts is still running.")

      repairTurn!.write("src/quests.ts", "from-repair\n")
      repairTurn!.ship("repair src/quests.ts")
      repairDone = true
      order.push("REPAIR_DONE")
      finishFakeThread(repairTurn!.thread, json({ done: true, summary: "Repaired src/quests.ts", checks: [{ what: "ok", passed: true, saw: "ok" }] }))

      const doneMain = await c.waitFor(qMain.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      need(!mergeStartedBeforeRepairDone, "Merge task started before repair finished.")
      need(order.join(",") === "REPAIR_START,REPAIR_DONE,MERGE", `Unexpected order: ${order.join(",")}`)
      need(doneMain.state === "delivered" && c.mainFile(p, "src/quests.ts") === "from-other-main\nfrom-repair\n", `Unexpected final src/quests.ts: ${c.mainFile(p, "src/quests.ts")}`)
    }

    // Part 2: a running task on another file (src/other.ts) does NOT hold the merge task on src/quests.ts.
    {
      const p = c.project({ push: "alone" }, { "src/quests.ts": "base\n", "src/other.ts": "other-0\n" })
      let otherTurn: Turn | undefined
      let otherTaskDone = false, mergeRanWhileOtherRunning = false

      c.agent(byRole({
        leader: t => {
          const isOtherQ = t.message.includes("Unrelated main conflict")
          return json({
            summary: isOtherQ ? "Other quest edits src/quests.ts." : "Two-task quest.",
            hard: 1,
            tasks: isOtherQ
              ? [{ n: 1, title: "Main conflict edit", brief: "Edit src/quests.ts", role: "builder", done_means: "ok", files: ["src/quests.ts"], after: [] }]
              : [
                  { n: 1, title: "Edit quests", brief: "Edit src/quests.ts", role: "builder", done_means: "ok", files: ["src/quests.ts"], after: [] },
                  { n: 2, title: "Edit other", brief: "Edit src/other.ts", role: "builder", done_means: "ok", files: ["src/other.ts"], after: [1] },
                ],
            tests: ["ok"],
            ask: false,
          })
        },
        builder: t => {
          if (t.title.includes("Main conflict edit")) {
            t.write("src/quests.ts", "from-main-2\n")
            t.ship("main conflict 2")
            return json({ done: true, summary: "Main conflict edit", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          }
          if (t.title.includes("Edit quests")) {
            t.write("src/quests.ts", "from-t1\n")
            t.ship("t1 quests")
            return json({ done: true, summary: "T1 quests", checks: [{ what: "ok", passed: true, saw: "ok" }] })
          }
          otherTurn = t
          return { status: "running", text: "" }
        },
        check: passCheck,
        repair: t => {
          if (!otherTaskDone) mergeRanWhileOtherRunning = true
          t.git("fetch", "-q", "origin")
          try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
          t.write("src/quests.ts", "from-main-2\nfrom-t1\n")
          t.ship("merge while unrelated task runs")
          return json({ done: true, summary: "Merged cleanly", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        },
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const qMain = c.post(p, { title: "Unrelated running task", goal: "Unrelated running task edits src/quests.ts then src/other.ts" })
      await c.waitUntil("Task 2 is running on src/other.ts", () =>
        c.tasks(qMain.id).some(t => t.n === 2 && t.state === "running" && !!t.run))

      const qOther = c.post(p, { title: "Unrelated main conflict", goal: "Unrelated main conflict edits src/quests.ts" })
      await c.waitFor(qOther.id, x => x.state === "delivered" && !!x.cleaned, 45_000)

      await c.waitUntil("Merge task finishes while Task 2 is still running", () =>
        c.tasks(qMain.id).some(t => t.title.includes("Bring it together") && t.state === "done"))
      need(mergeRanWhileOtherRunning, "Merge task must run without waiting for unrelated running Task 2.")
      const mt = c.tasks(qMain.id).find(t => t.title.includes("Bring it together"))!
      need(mt.after.length === 0, `Merge task must not wait on Task 2 (src/other.ts), got after=${JSON.stringify(mt.after)}`)

      otherTurn!.write("src/other.ts", "other-1\n")
      otherTurn!.ship("t2 other")
      otherTaskDone = true
      finishFakeThread(otherTurn!.thread, json({ done: true, summary: "T2 other", checks: [{ what: "ok", passed: true, saw: "ok" }] }))

      await c.waitFor(qMain.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      need(c.mainFile(p, "src/quests.ts") === "from-main-2\nfrom-t1\n" && c.mainFile(p, "src/other.ts") === "other-1\n", "Both files must reach main.")
    }
  })

  await scenario("no helper check when the Judge comes next", async c => {
    const p = c.project({ push: "alone" })
    let buildTries = 0, judgeCalls = 0
    c.agent(byRole({
      leader: json({
        summary: "Write solo.txt.",
        hard: 1,
        tasks: [
          { n: 1, title: "Write solo", brief: "Write v2 to solo.txt", role: "builder", done_means: "solo.txt says v2", files: ["solo.txt"], after: [] },
        ],
        tests: ["solo.txt says v2"],
        ask: false,
      }),
      builder: t => {
        buildTries++
        if (buildTries === 1) {
          t.write("solo.txt", "broken\n")
          t.ship("Write broken solo.txt")
          return json({ done: true, summary: "Tried solo.txt", checks: [{ what: "bun run check", passed: false, saw: "failed test" }] })
        }
        t.write("solo.txt", "v1\n")
        t.ship("Write v1 solo.txt")
        return json({ done: true, summary: "Wrote solo.txt", checks: [{ what: "bun run check", passed: true, saw: "ok" }] })
      },
      repair: t => {
        t.write("solo.txt", "v2\n")
        t.ship("Repair solo.txt to v2")
        return json({ done: true, summary: "Repaired solo.txt", checks: [{ what: "bun run check", passed: true, saw: "ok" }] })
      },
      check: () => { throw new Error("No helper check should run when the Judge comes next.") },
      judge: () => {
        judgeCalls++
        if (judgeCalls === 1) return json({ passed: false, evidence: ["solo.txt says v1"], findings: [{ text: "solo.txt must say v2", stops: "must", was: 0 }] })
        return json({ passed: true, evidence: ["solo.txt says v2"], problems: [] })
      },
    }))
    const q = c.post(p, { title: "Solo builder skips helper check", goal: "solo.txt says v2" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(buildTries === 2, `Expected builder to redo after failed own check, saw ${buildTries} tries.`)
    need(judgeCalls === 2, `Expected 2 Judge calls, saw ${judgeCalls}.`)
    const checkTurns = c.turns.filter(t => t.title.includes("[CHECK]"))
    need(checkTurns.length === 0, `Expected no [CHECK] turns, saw ${checkTurns.map(t => t.title).join(", ")}.`)
    need(!(done.events ?? []).some(e => e.what === "check"), "Quest events must contain no check event.")
    const tasks = c.tasks(q.id)
    need(tasks.length === 2 && tasks.every(t => t.state === "done" && t.checked === "Nobody else checked it: the Judge tries exactly this next."),
      `Expected both tasks done with skip note, got ${JSON.stringify(tasks.map(t => ({ n: t.n, state: t.state, checked: t.checked })))}`)
    need(c.mainFile(p, "solo.txt") === "v2\n", `Expected solo.txt to say v2, got ${c.mainFile(p, "solo.txt")}`)
  })

  await scenario("a branch that does not merge goes back without a check", async c => {
    const p = c.project({ push: "alone" }, { "shared.txt": "base\n" })
    let questId = "", t2Turn = 0, t2FirstThread = "", t2SecondThread = "", t2SecondPrompt = "", t2Checks = 0, t2CheckedBeforeRetry = false
    c.agent(byRole({
      leader: json({
        summary: "Two parallel builders edit shared.txt.",
        hard: 1,
        tasks: [
          { n: 1, title: "Parallel one", brief: "Write line one to shared.txt", role: "builder", done_means: "shared.txt has one", files: [], after: [] },
          { n: 2, title: "Parallel two", brief: "Write line two to shared.txt", role: "builder", done_means: "shared.txt has one and two", files: [], after: [] },
        ],
        tests: ["shared.txt has one and two"],
        ask: false,
      }),
      builder: async t => {
        if (t.title.includes("Parallel one")) {
          t.write("shared.txt", "one\n")
          t.ship("Task one writes one")
          return json({ done: true, summary: "Wrote one", checks: [{ what: "cat shared.txt", passed: true, saw: "one" }] })
        }
        t2Turn++
        if (t2Turn === 1) {
          t2FirstThread = t.thread
          for (const end = Date.now() + 20_000; Date.now() < end; await Bun.sleep(30)) {
            if (questId && c.tasks(questId).find(x => x.n === 1)?.state === "done") break
          }
          t.write("shared.txt", "two-only\n")
          t.ship("Task two conflicting commit")
          return json({ done: true, summary: "Wrote two", checks: [{ what: "cat shared.txt", passed: true, saw: "two-only" }] })
        }
        t2SecondThread = t.thread
        t2SecondPrompt = t.message
        if (t2Checks > 0) t2CheckedBeforeRetry = true
        t.git("fetch", "-q", "origin")
        const qDoc = c.store.get("quest", questId)!
        try { t.git("merge", "-q", "--no-edit", `origin/ichor/q${qDoc.n}`) } catch {}
        t.write("shared.txt", "one\ntwo\n")
        t.ship("Task two merged both sides")
        return json({ done: true, summary: "Merged both", checks: [{ what: "cat shared.txt", passed: true, saw: "one two" }] })
      },
      check: t => {
        if (t.title.includes("[T2][CHECK]")) t2Checks++
        return passCheck
      },
      judge: json({ passed: true, evidence: ["shared.txt has one and two"], problems: [] }),
    }))
    const q = c.post(p, { title: "Conflict skips check", goal: "shared.txt has one and two" })
    questId = q.id
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(!t2CheckedBeforeRetry, "Conflicting first commit of task 2 must not be checked before going back.")
    need(t2Checks === 1, `Expected exactly 1 check for task 2 (only its merged commit), saw ${t2Checks}.`)
    need(t2FirstThread && t2SecondThread === t2FirstThread, `Expected task 2 merge retry in same thread (${t2FirstThread}), got ${t2SecondThread}.`)
    need(t2SecondPrompt.includes(`origin/ichor/q${q.n}`) && t2SecondPrompt.includes("shared.txt") && t2SecondPrompt.includes("keep both sides"),
      `Expected merge instructions in task 2 retry prompt, got:\n${t2SecondPrompt}`)
    const t2 = c.tasks(q.id).find(t => t.n === 2)
    need(t2 && t2.tries === 1 && !t2.tried?.length, `Task 2 merge conflict must keep tries=1, got tries=${t2?.tries} tried=${JSON.stringify(t2?.tried)}.`)
    need((done.events ?? []).some(e => e.what === "again" && e.n === 2 && e.cause === "merge" && e.from === "task"),
      "Expected again event with cause='merge' and from='task' for task 2.")
    need(c.mainFile(p, "shared.txt") === "one\ntwo\n", `Expected shared.txt to have one and two, got ${c.mainFile(p, "shared.txt")}`)
  })

  await scenario("long plan brief, done_means and test reach builder and Judge whole", async c => {
    const p = c.project({ push: "alone" })
    const makeMarked = (len: number, start: string, end: string) =>
      `${start}${"w ".repeat(Math.floor((len - start.length - end.length) / 2))}${end}`.padEnd(len, "x").slice(0, len - end.length) + end
    const longBrief = makeMarked(9_000, "BRIEF_START_9K ", " BRIEF_END_9K")
    const longDoneMeans = makeMarked(2_000, "DONE_START_2K ", " DONE_END_2K")
    const longTest = makeMarked(1_000, "TEST_START_1K ", " TEST_END_1K")
    const assumedLine = "Assume single-file output stays UTF-8 (ASSUMED_MARK_END)"
    need(longBrief.length === 9_000 && longDoneMeans.length === 2_000 && longTest.length === 1_000,
      `Bad test string lengths: ${longBrief.length}, ${longDoneMeans.length}, ${longTest.length}`)

    let builderPrompt = "", judgePrompt = ""
    c.agent(byRole({
      leader: json({
        summary: "Write whole.txt with long plan fields.",
        hard: 1,
        tasks: [{ n: 1, title: "Write whole", brief: longBrief, role: "builder", done_means: longDoneMeans, files: ["whole.txt"], after: [] }],
        tests: [longTest],
        assumed: [assumedLine],
        ask: false,
      }),
      builder: t => {
        builderPrompt = t.message
        t.write("whole.txt", "whole\n")
        t.ship("Write whole.txt")
        return json({ done: true, summary: "Wrote whole.txt", checks: [{ what: "cat whole.txt", passed: true, saw: "whole" }] })
      },
      check: passCheck,
      judge: t => {
        judgePrompt = t.message
        return json({ passed: true, evidence: ["whole.txt verified"], problems: [] })
      },
    }))

    const q = c.post(p, { title: "Long plan uncut", goal: "whole.txt exists" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(builderPrompt.includes("BRIEF_START_9K") && builderPrompt.includes("BRIEF_END_9K") && builderPrompt.includes(longBrief),
      "Builder must receive the full 9,000-char brief with its end mark.")
    need(builderPrompt.includes("DONE_START_2K") && builderPrompt.includes("DONE_END_2K") && builderPrompt.includes(longDoneMeans),
      "Builder must receive the full 2,000-char done_means with its end mark.")
    need(judgePrompt.includes("DONE_START_2K") && judgePrompt.includes("DONE_END_2K") && judgePrompt.includes(longDoneMeans),
      "Judge must receive the full 2,000-char done_means with its end mark.")
    need(judgePrompt.includes("TEST_START_1K") && judgePrompt.includes("TEST_END_1K") && judgePrompt.includes(longTest),
      "Judge must receive the full 1,000-char test with its end mark.")
    need(judgePrompt.includes("ASSUMED_MARK_END"), "Judge must receive q.plan.assumed.")
    need(done.plan?.tests[0] === longTest && done.plan?.assumed[0] === assumedLine, "Stored quest.plan must keep tests and assumed uncut.")
    need(c.mainFile(p, "whole.txt") === "whole\n", "whole.txt must be on main.")
  })

  await scenario("plan over a limit returns to the same Leader and stops stuck after tries", async c => {
    // Part A: brief over 50,000 chars goes back to the same Leader in the same thread; no task exists before the shorter plan; then quest delivers.
    const p1 = c.project({ push: "alone" })
    let q1Id = "", leaderThread1 = "", leaderThread2 = "", leaderPrompt2 = "", tasksBeforeShorter = -1
    const overBrief = "z".repeat(51_200)
    c.agent(byRole({
      leader: t => {
        if (t.turn === 1) {
          leaderThread1 = t.thread
          return json({
            summary: "Too long plan.",
            hard: 1,
            tasks: [{ n: 1, title: "Huge task", brief: overBrief, role: "builder", done_means: "short.txt exists", files: ["short.txt"], after: [] }],
            tests: ["short.txt exists"],
            ask: false,
          })
        }
        leaderThread2 = t.thread
        leaderPrompt2 = t.message
        tasksBeforeShorter = c.tasks(q1Id).length
        return json({
          summary: "Shorter plan.",
          hard: 1,
          tasks: [{ n: 1, title: "Short task", brief: "Write ok to short.txt", role: "builder", done_means: "short.txt exists", files: ["short.txt"], after: [] }],
          tests: ["short.txt exists"],
          ask: false,
        })
      },
      builder: t => {
        t.write("short.txt", "ok\n")
        t.ship("Write short.txt")
        return json({ done: true, summary: "Wrote short.txt", checks: [{ what: "cat short.txt", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["short.txt exists"], problems: [] }),
    }))

    const q1 = c.post(p1, { title: "Over-limit plan recovers", goal: "short.txt exists" })
    q1Id = q1.id
    const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(leaderThread1 && leaderThread2 === leaderThread1,
      `Shorter-plan request must go to the same Leader thread (${leaderThread1}), got ${leaderThread2}.`)
    need(leaderPrompt2.includes("task 1, brief: 51,200 characters, at most 50,000"),
      `Second Leader turn must name the over-limit brief:\n${leaderPrompt2}`)
    need(tasksBeforeShorter === 0, `No task may exist before the shorter plan arrives, saw ${tasksBeforeShorter}.`)
    need(done1.state === "delivered" && c.mainFile(p1, "short.txt") === "ok\n", "Recovered quest must deliver short.txt.")

    // Part B: a Leader that is always too long ends stuck after TRIES (3) with the reason naming the limit, and no tasks saved.
    const p2 = c.project({ push: "alone" })
    const seenThreads = new Set<string>()
    let leaderTurns = 0
    c.agent(byRole({
      leader: t => {
        leaderTurns++
        seenThreads.add(t.thread)
        return json({
          summary: `Still too long (turn ${t.turn}).`,
          hard: 1,
          tasks: [{ n: 1, title: "Always huge", brief: `${"q".repeat(51_190)} turn ${t.turn}`.padEnd(51_200, "q"), role: "builder", done_means: "never.txt", files: ["never.txt"], after: [] }],
          tests: ["never.txt exists"],
          ask: false,
        })
      },
    }))

    const q2 = c.post(p2, { title: "Always over-limit plan", goal: "never.txt exists" })
    const stuck2 = await c.waitFor(q2.id, x => x.state === "stuck", 45_000)
    need(leaderTurns === 3, `Expected 3 Leader tries before stuck, saw ${leaderTurns}.`)
    need(seenThreads.size === 1, `Expected all 3 tries in the same Leader thread, saw ${seenThreads.size} threads.`)
    need(stuck2.why?.includes("task 1, brief: 51,200 characters, at most 50,000"),
      `Stuck reason must name the over-limit line, got: ${stuck2.why}`)
    need(c.tasks(q2.id).length === 0, `No task may ever be saved from an over-limit plan, saw ${c.tasks(q2.id).length}.`)
  })
} finally {
  cleanup()
}

process.exit(failed ? 1 : 0)
