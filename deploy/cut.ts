#!/usr/bin/env bun
/**
 * Runs the real Ichor engine (quests.post + tick) with a real Leader model (`claude -p`) in an isolated
 * temporary HOME / ICHOR_HOME / T3CODE_HOME (with TS_KEY unset and a local bare origin) to verify that
 * a Leader cuts a big wish into 2-5 campaign quests and plans a small wish whole.
 *
 * Run by hand (not part of `bun run check`):
 *   bun deploy/cut.ts
 *   bun deploy/cut.ts --only big --runs 2
 *   bun deploy/cut.ts --only small
 *   bun deploy/cut.ts --wish /path/to/wish.txt
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { distinctFiles, SPLIT_MAX, SPLIT_MIN } from "../src/campaign.ts"
import type { Project, Quest, Task } from "../src/types.ts"

const DEFAULT_MODEL = "claudeAgent/claude-opus-5-6:high"
const DEFAULT_COMMIT = "492fb5bc"
const REPO_ROOT = resolve(import.meta.dir, "..")

const DEFAULT_BIG_WISH =
  "One small quest: the God cuts wishes so that they are done and live quickly. " +
  "1. A wish with several parts becomes a campaign: a row of small quests, each with one topic that is useful for itself, at most two or three parts and about ten files, and goes live alone. The God says it in two lines: what comes first, what then. The map draws the campaign as a vein. " +
  "2. The order is set by the God: after only where one really needs the other; all else side by side. Quests of a campaign that wait are not planned before their turn. " +
  "3. The Leader is the second guard: when its plan needs more than three parts or about fifteen files, it answers with the cut, and Ichor makes the quests from it, without asking. " +
  "4. A quest that grows by additions of the owner: an addition with a topic of its own becomes the next quest of the campaign. " +
  "5. How the God cuts is a skill in its folder with good and bad examples from this workspace history, and the nightly learning improves it by what was quick and what was not. " +
  "Proof: ten real wishes through the real God model as a table, and trials."

const SMALL_WISH = "On the quest page the button Add something should be called Add."

type CaseKind = "big" | "small"

type ClaudeCallLog = {
  thread: string
  turn: number
  resumed: boolean
  sessionId?: string
  model: string
  effort?: string
  cwd: string
  prompt: string
  rawStdout: string
  rawStderr: string
  resultText: string
  durationMs: number
  attempts: number
}

type CutPartRow = {
  n: number
  order: number
  after: number[]
  title: string
  goalLength: number
  goal: string
  hasWords: boolean
  hasNotes: boolean
  hasCampaign: boolean
}

type PlanSummary = {
  summary: string
  tasksCount: number
  filesCount: number
  files: string[]
  tasks: { n: number; title: string; role: string; files: string[] }[]
}

type RunChecks = {
  wordsOnAllParts: boolean
  notesOnAllParts: boolean
  campaignOnAllParts: boolean
  allPaused: boolean
  noBuildersStarted: boolean
  noPartsPlanned: boolean
}

type CaseRunResult = {
  case: CaseKind
  run: number
  model: string
  commit: string
  outcome: "cut" | "plan" | "stuck" | "error"
  ok: boolean
  reason?: string
  durationMs: number
  leaderTurns: number
  campaign?: { id: string; name: string }
  cutMessage?: string
  parts: CutPartRow[]
  plan?: PlanSummary
  checks: RunChecks
  table: string
  rawFile?: string
}

// --- CLI parsing ---

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const i = argv.indexOf(flag)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const has = (flag: string) => argv.includes(flag)
  return {
    model: get("--model") ?? DEFAULT_MODEL,
    wish: get("--wish"),
    only: (get("--only") ?? "both") as "big" | "small" | "both",
    runs: Number(get("--runs") ?? 1),
    commit: get("--commit") ?? DEFAULT_COMMIT,
    jsonOut: get("--json"),
    rawDir: get("--raw"),
    help: has("--help") || has("-h"),
    // Internal worker flags
    workerCase: get("--worker-case") as CaseKind | undefined,
    workerRun: get("--worker-run") ? Number(get("--worker-run")) : undefined,
    workerWishFile: get("--worker-wish-file"),
  }
}

function usage(): string {
  return `Usage: bun deploy/cut.ts [options]
  --model <spec>          Leader model (default: ${DEFAULT_MODEL})
  --wish <file>           Replace the big wish text with the contents of <file>
  --only <big|small|both> Which wish(es) to run (default: both)
  --runs <n>              Runs per selected case (default: 1)
  --commit <rev>          Commit for the Leader's repository checkout (default: ${DEFAULT_COMMIT})
  --json <file>           Write full structured JSON output to <file>
  --raw <folder>          Directory outside the repository for raw model answers
  -h, --help              Show this help without calling a model`
}

function parseModelSpec(spec: string) {
  const [path = "", effort] = spec.split(":")
  const at = path.indexOf("/")
  return { provider: at >= 0 ? path.slice(0, at) : "claudeAgent", name: at >= 0 ? path.slice(at + 1) : path, effort }
}

function gitCmd(args: string[], cwd?: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  const out = new TextDecoder().decode(r.stdout)
  const err = new TextDecoder().decode(r.stderr)
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${(err || out).trim()}`)
  return out
}

function gitRev(dir: string, ref = "HEAD"): string {
  const r = Bun.spawnSync(["git", "rev-parse", "--short", ref], { cwd: dir, stdout: "pipe", stderr: "pipe" })
  return r.exitCode === 0 ? new TextDecoder().decode(r.stdout).trim() : "unknown"
}

function titleFromWish(wish: string, fallback: string): string {
  const first = wish.replace(/\s+/g, " ").trim().split(/[:.!?\n]/)[0]?.trim() ?? ""
  return (first || fallback).slice(0, 80)
}

function atomicWriteJson(path: string, data: unknown) {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`
  writeFileSync(tmp, JSON.stringify(data))
  renameSync(tmp, path)
}

// --- Async fake T3 Code CLI (returns immediately; background claude -p writes completion to thread file) ---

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

async function startTurn(payload: Record<string, unknown>) {
  const endpoint = readFileSync(urlFile, "utf8").trim()
  const r = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })
  if (!r.ok) { console.error(await r.text()); process.exit(1) }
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
    out.push({ threadId: d.threadId, title: d.title, status: d.status, link: d.link, updatedAt: d.updatedAt, settled: !!d.settled, pendingBackgroundTasks: 0 })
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
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  d.settled = true
  d.updatedAt = new Date().toISOString()
  atomicWrite(threadPath(id), d)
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
    link: \`t3://cut/\${threadId}\`, status: "running", updatedAt: new Date().toISOString(), runCount: 1, pendingRequestCount: 0,
    messages: [{ role: "user", text: message }],
  }
  const file = threadPath(threadId)
  atomicWrite(file, doc)
  await startTurn({ thread: threadId, threadFile: file, title, model: fullModel, message, branch, worktree, turn: 1 })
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
  const file = threadPath(id)
  atomicWrite(file, d)
  await startTurn({ thread: id, threadFile: file, title: d.title, model: d.fullModel, message, branch: d.branch, worktree: d.worktree, turn: d.runCount })
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}
console.error(\`Unknown cut t3 command: \${args.join(" ")}\`)
process.exit(1)
`

// --- Real Claude CLI invocation (read-only repo tools allowed, all writing tools denied) ---

const ALLOWED_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Bash(git status)",
  "Bash(git status *)",
  "Bash(git log)",
  "Bash(git log *)",
  "Bash(git show)",
  "Bash(git show *)",
  "Bash(git diff)",
  "Bash(git diff *)",
  "Bash(git grep *)",
  "Bash(git ls-files)",
  "Bash(git ls-files *)",
  "Bash(git ls-tree *)",
  "Bash(git rev-parse *)",
  "Bash(git rev-list *)",
  "Bash(git branch --list)",
  "Bash(git branch --show-current)",
  "Bash(git cat-file *)",
  "Bash(git shortlog)",
  "Bash(git shortlog *)",
].join(",")

const DISALLOWED_TOOLS = [
  "Edit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Agent",
  "Task",
  "Bash(git *--output*)",
  "Bash(git *--ext-diff*)",
  "Bash(git *--textconv*)",
  "Bash(git *--open-files-in-pager*)",
  "Bash(git grep *-O*)",
  "Bash(git push*)",
  "Bash(git commit*)",
  "Bash(git add*)",
  "Bash(git checkout*)",
  "Bash(git switch*)",
  "Bash(git reset*)",
  "Bash(git clean*)",
  "Bash(git merge*)",
  "Bash(git rebase*)",
  "Bash(git cherry-pick*)",
  "Bash(git stash*)",
  "Bash(git rm*)",
  "Bash(git mv*)",
  "Bash(git tag*)",
  "Bash(git config*)",
  "Bash(git remote*)",
  "Bash(git fetch*)",
  "Bash(git pull*)",
  "Bash(git clone*)",
  "Bash(git init*)",
  "Bash(git worktree*)",
  "Bash(git restore*)",
  "Bash(git revert*)",
  "Bash(git apply*)",
  "Bash(git am*)",
  "Bash(git update-ref*)",
  "Bash(git update-index*)",
  "Bash(git symbolic-ref*)",
  "Bash(git branch -d*)",
  "Bash(git branch -D*)",
  "Bash(git branch -m*)",
  "Bash(git branch -M*)",
  "Bash(git branch -c*)",
  "Bash(git branch -C*)",
  "Bash(git branch -f*)",
  "Bash(git branch -v*)",
  "Bash(git branch -u*)",
  "Bash(git branch --delete*)",
  "Bash(git branch --force*)",
  "Bash(git branch --move*)",
  "Bash(git branch --copy*)",
  "Bash(git branch --set-upstream*)",
  "Bash(git branch --unset-upstream*)",
  "Bash(git branch --edit-description*)",
].join(",")

function installReadOnlyGit(root: string): string {
  const realGit = Bun.which("git")
  if (!realGit) throw new Error("Could not find git on PATH.")
  const binDir = join(root, "ro-bin")
  mkdirSync(binDir, { recursive: true })
  const shim = `#!/usr/bin/env bash
set -euo pipefail
real_git=${JSON.stringify(realGit)}
sub="\${1:-}"
case "$sub" in
  status|log|show|diff|grep|ls-files|ls-tree|rev-parse|rev-list|cat-file|shortlog)
    shift
    for arg in "$@"; do
      case "$arg" in
        --output|--output=*|--ext-diff|--textconv|--open-files-in-pager|-O|-O*)
          echo "Refused: read-only git does not allow '$arg'." >&2
          exit 126
          ;;
      esac
    done
    exec "$real_git" --no-optional-locks "$sub" "$@"
    ;;
  branch)
    shift
    if [ "$#" -eq 1 ] && { [ "$1" = "--show-current" ] || [ "$1" = "--list" ]; }; then
      exec "$real_git" --no-optional-locks branch "$1"
    fi
    echo "Refused: read-only git branch allows only --show-current or --list." >&2
    exit 126
    ;;
  *)
    echo "Refused: read-only git does not allow '$sub'." >&2
    exit 126
    ;;
esac
`
  const gitPath = join(binDir, "git")
  writeFileSync(gitPath, shim)
  chmodSync(gitPath, 0o755)
  return binDir
}

const TRANSIENT_ERROR =
  /timed? ?out|econn|enotfound|eai_again|etimedout|socket|network|connection (refused|reset|closed)|fetch failed|5\d\d|502|503|504|529|overloaded|rate.?limit|429|temporar|broken pipe|tls|ssl|stream/i
const UNREACHABLE_ERROR =
  /not logged in|please run.*login|authentication|invalid.?api.?key|unauthorized|401|model.*not found|not available|unknown model|does not exist|permission denied/i

async function callClaude(
  prompt: string,
  modelSpec: string,
  worktreeCwd: string,
  realHome: string,
  roBinDir: string,
  resumeSession?: string,
): Promise<{ text: string; sessionId?: string; rawStdout: string; rawStderr: string; durationMs: number; attempts: number }> {
  const m = parseModelSpec(modelSpec)
  const args = [
    "claude",
    "-p",
    "--model",
    m.name,
    ...(m.effort ? ["--effort", m.effort] : []),
    "--output-format",
    "json",
    "--permission-mode",
    "dontAsk",
    "--tools",
    "Read,Grep,Glob,Bash",
    "--allowedTools",
    ALLOWED_TOOLS,
    "--disallowedTools",
    DISALLOWED_TOOLS,
    "--strict-mcp-config",
    "--disable-slash-commands",
    ...(resumeSession ? ["--resume", resumeSession] : []),
  ]
  // Real HOME is passed ONLY to the claude process for its login; TS_KEY/ICHOR_HOME/T3CODE_HOME stay unset.
  // Prepend read-only git wrapper on PATH so mutating git flags/subcommands fail even if invoked directly.
  const env: Record<string, string> = {
    PATH: `${roBinDir}:${process.env.PATH ?? ""}`,
    HOME: realHome,
    TERM: "dumb",
  }
  for (const k of [
    "XDG_CONFIG_HOME",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
  ]) {
    if (process.env[k]) env[k] = process.env[k]!
  }

  let lastErr = ""
  const maxAttempts = 3
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const started = Date.now()
    const proc = Bun.spawn(args, {
      cwd: worktreeCwd,
      stdin: new TextEncoder().encode(prompt),
      stdout: "pipe",
      stderr: "pipe",
      env,
    })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        proc.kill("SIGKILL")
      } catch {}
    }, 600_000)
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    clearTimeout(timer)
    const durationMs = Date.now() - started

    if (timedOut) {
      lastErr = "claude -p timed out after 600s"
      if (attempt < maxAttempts) {
        await Bun.sleep(attempt * 3_000)
        continue
      }
      throw new Error(`CONNECTION_FAILED: ${lastErr}`)
    }

    let parsed: { is_error?: boolean; result?: unknown; session_id?: string } | undefined
    try {
      parsed = JSON.parse(stdout.trim())
    } catch {}

    if (exitCode === 0 && parsed && !parsed.is_error && typeof parsed.result === "string") {
      return {
        text: parsed.result,
        sessionId: parsed.session_id,
        rawStdout: stdout,
        rawStderr: stderr,
        durationMs,
        attempts: attempt,
      }
    }

    const detail = `${stderr}\n${typeof parsed?.result === "string" ? parsed.result : stdout}`.trim().slice(0, 600)
    lastErr = `claude -p exit=${exitCode} is_error=${String(parsed?.is_error)} ${detail}`
    if (UNREACHABLE_ERROR.test(detail)) {
      throw new Error(`MODEL_UNREACHABLE: ${m.name} (${lastErr})`)
    }
    if (attempt < maxAttempts && (TRANSIENT_ERROR.test(detail) || (exitCode !== 0 && !parsed))) {
      await Bun.sleep(attempt * 3_000)
      continue
    }
    throw new Error(`CONNECTION_FAILED: ${lastErr}`)
  }
  throw new Error(`CONNECTION_FAILED: ${lastErr}`)
}

// --- Formatting ---

const escCell = (s: string) => s.replaceAll("|", "\\|").replace(/\s+/g, " ").trim()

function formatPartsTable(parts: CutPartRow[]): string {
  const lines = [
    "| Quest | Order | After | Title | Goal chars |",
    "| ---: | ---: | --- | --- | ---: |",
    ...parts.map(p => {
      const orderStr = p.order > 0 ? String(p.order) : "—"
      const afterStr = p.after.length ? p.after.map(n => `#${n}`).join(", ") : "—"
      return `| #${p.n} | ${orderStr} | ${afterStr} | ${escCell(p.title)} | ${p.goalLength} |`
    }),
  ]
  return lines.join("\n")
}

function sameStrList(a: readonly string[] | undefined, b: readonly string[]): boolean {
  return !!a && a.length === b.length && a.every((v, i) => v === b[i])
}

function printRunReport(res: CaseRunResult) {
  const sec = (res.durationMs / 1000).toFixed(1)
  const tag = res.ok ? "PASS" : "FAIL"
  console.log(`\n=== ${res.case.toUpperCase()} wish (run ${res.run}) — ${tag} [${res.outcome}] ===`)
  console.log(`Model: ${res.model} | Checkout: ${res.commit} | Time: ${sec}s | Leader turns: ${res.leaderTurns}`)
  if (res.campaign) console.log(`Campaign: ${res.campaign.name} (${res.campaign.id})`)
  if (res.cutMessage) console.log(`Chat message:\n${res.cutMessage}`)
  if (res.reason) console.log(`Reason: ${res.reason}`)

  if (res.table) {
    console.log(`\n${res.table}\n`)
  }

  if (res.outcome === "cut") {
    for (const p of res.parts) {
      const afterStr = p.after.length ? p.after.map(n => `#${n}`).join(", ") : "—"
      console.log(`--- Quest #${p.n} (order ${p.order}, after: ${afterStr}): ${p.title} [${p.goalLength} chars] ---`)
      console.log(p.goal)
      console.log("")
    }
    console.log("Checks:")
    console.log(`- words on every part:    ${res.checks.wordsOnAllParts ? "PASS" : "FAIL"}`)
    console.log(`- notes on every part:    ${res.checks.notesOnAllParts ? "PASS" : "FAIL"}`)
    console.log(`- campaign on every part: ${res.checks.campaignOnAllParts ? "PASS" : "FAIL"}`)
    console.log(`- all quests paused:      ${res.checks.allPaused ? "PASS" : "FAIL"}`)
    console.log(`- no builders started:    ${res.checks.noBuildersStarted ? "PASS" : "FAIL"}`)
    console.log(`- no cut parts planned:   ${res.checks.noPartsPlanned ? "PASS" : "FAIL"}`)
  } else if (res.outcome === "plan" && res.plan) {
    console.log(`Plan: ${res.plan.tasksCount} task(s), ${res.plan.filesCount} file(s)`)
    console.log(`Summary: ${res.plan.summary}`)
    for (const t of res.plan.tasks) {
      console.log(`  - T${t.n} [${t.role}] ${t.title}${t.files.length ? ` (${t.files.join(", ")})` : ""}`)
    }
    if (res.parts[0]) {
      console.log(`\nGoal (${res.parts[0].goalLength} chars):\n${res.parts[0].goal}`)
    }
    console.log("\nChecks:")
    console.log(`- all quests paused:      ${res.checks.allPaused ? "PASS" : "FAIL"}`)
    console.log(`- no builders started:    ${res.checks.noBuildersStarted ? "PASS" : "FAIL"}`)
  }
  if (res.rawFile) console.log(`Raw answer: ${res.rawFile}`)
}

// --- Isolated worker ---

async function runWorker(caseKind: CaseKind, runNum: number, modelSpec: string, commit: string, wishText: string, rawDir: string): Promise<CaseRunResult> {
  const root = process.env.ICHOR_CUT_ROOT!
  const realHome = process.env.ICHOR_CUT_REAL_HOME!
  const t3Home = join(root, "t3")

  // Ensure TS_KEY / TS_KEY_FILE are unset before store.ts is loaded.
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE

  // Git identity inside isolated HOME only.
  writeFileSync(join(root, ".gitconfig"), "[user]\n\tname = Ichor Cut\n\temail = cut@localhost\n[init]\n\tdefaultBranch = main\n")

  // Local bare clone of this repository at `commit` on `main` (nothing can reach GitHub).
  const bareOrigin = join(root, "origin.git")
  const objectFormat = gitCmd(["rev-parse", "--show-object-format"], REPO_ROOT).trim()
  gitCmd(["init", "-q", "--bare", "-b", "main", `--object-format=${objectFormat}`, bareOrigin])
  gitCmd(["push", "-q", bareOrigin, `${commit}:refs/heads/main`], REPO_ROOT)

  // Install fake T3 CLI inside isolated T3CODE_HOME and read-only git wrapper for claude -p.
  const roBinDir = installReadOnlyGit(root)
  const versionDir = join(t3Home, "runtime", "versions", "cut")
  mkdirSync(join(t3Home, "userdata"), { recursive: true })
  mkdirSync(versionDir, { recursive: true })
  writeFileSync(join(t3Home, "userdata", "server-runtime.json"), JSON.stringify({ serverVersion: "cut" }))
  writeFileSync(join(versionDir, "t3.ts"), FAKE_T3)
  writeFileSync(join(versionDir, "t3"), `#!/usr/bin/env bash\nexec "${process.execPath}" "${versionDir}/t3.ts" "$@"\n`)
  chmodSync(join(versionDir, "t3"), 0o755)

  // Dynamically import the real engine AFTER isolated env is active.
  const store = await import("../src/store.ts")
  const quests = await import("../src/quests.ts")

  if (!store.home.startsWith(root)) throw new Error(`Store home escaped isolation: ${store.home}`)
  if (store.state.kind !== "memory") throw new Error(`Expected in-memory store (TS_KEY unset), got ${store.state.kind}`)

  store.save("settings", {
    id: "main",
    rent: { on: false, most: 0, day_usd: 0, month_usd: 0, cpu: 2, memory_gb: 4, disk_gb: 20, idle_min: 10, delete_days: 1 },
  })

  const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
  store.save("server", { id: "local", ssh: null, on: true })
  store.show("server", { id: "local", ssh: null, on: true, load: freshLoad() })
  const renew = setInterval(() => {
    const s = store.get("server", "local")
    if (s) store.show("server", { ...s, load: freshLoad() })
  }, 5_000)
  renew.unref()

  const models: Project["models"] = {
    god: modelSpec,
    leader: modelSpec,
    party: "claudeAgent/claude-opus-5-6:medium",
    judge: "claudeAgent/claude-opus-5-6:high",
    helper: "claudeAgent/claude-haiku-5-5:low",
  }

  const project = store.save("project", {
    id: "proj-ichor",
    name: "Ichor",
    url: bareOrigin,
    branch: "main",
    rule: "any",
    servers: [],
    push: "alone",
    models,
  })

  const sessions = new Map<string, string>()
  const callLogs: ClaudeCallLog[] = []
  let activeTurns = 0
  let done = false
  let fatalError: string | undefined
  let postedQuestId = ""
  let postedQuestN = 0

  type TurnReq = {
    thread: string
    threadFile: string
    title: string
    model: string
    message: string
    branch: string
    worktree: string
    turn: number
  }

  async function runTurn(body: TurnReq) {
    activeTurns++
    try {
      const prevSession = sessions.get(body.thread)
      const res = await callClaude(body.message, body.model, body.worktree, realHome, roBinDir, prevSession)
      if (res.sessionId) sessions.set(body.thread, res.sessionId)
      callLogs.push({
        thread: body.thread,
        turn: body.turn,
        resumed: !!prevSession,
        sessionId: res.sessionId,
        model: body.model,
        effort: parseModelSpec(body.model).effort,
        cwd: body.worktree,
        prompt: body.message,
        rawStdout: res.rawStdout,
        rawStderr: res.rawStderr,
        resultText: res.text,
        durationMs: res.durationMs,
        attempts: res.attempts,
      })
      const doc = JSON.parse(readFileSync(body.threadFile, "utf8"))
      doc.status = "completed"
      doc.error = undefined
      doc.pendingRequestCount = 0
      doc.messages.push({ role: "assistant", text: res.text })
      doc.updatedAt = new Date().toISOString()
      atomicWriteJson(body.threadFile, doc)
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e)
      fatalError ??= err
      try {
        const doc = JSON.parse(readFileSync(body.threadFile, "utf8"))
        doc.status = "failed"
        doc.error = err
        doc.updatedAt = new Date().toISOString()
        atomicWriteJson(body.threadFile, doc)
      } catch {}
    } finally {
      activeTurns--
    }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      const body = (await r.json()) as TurnReq
      const expectedPrefix = `[Q${postedQuestN}][LEADER]`
      const q0 = postedQuestId ? store.get("quest", postedQuestId) : undefined
      if (done || !body.title.startsWith(expectedPrefix) || q0?.part) {
        return new Response(`Refusing non-initial-leader turn: ${body.title}`, { status: 409 })
      }
      void runTurn(body)
      return Response.json({ accepted: true })
    },
  })
  writeFileSync(join(t3Home, "agent.url"), `http://127.0.0.1:${server.port}/turn`)

  const started = Date.now()
  const noteId = `note-${caseKind}-r${runNum}`
  const expectedWords = [wishText]
  const expectedNotes = [noteId]
  const title = titleFromWish(wishText, caseKind === "big" ? "One small quest" : "Rename Add something button")

  const stopListen = store.listen(c => {
    if ("gone" in c || c.kind !== "quest" || c.doc.id !== postedQuestId) return
    const q = c.doc
    if (q.part || q.state === "working" || q.state === "asking" || q.state === "stuck" || q.state === "stopped") {
      done = true
    }
  })

  try {
    const q0 = quests.post(project, {
      title,
      goal: wishText,
      words: expectedWords,
      notes: expectedNotes,
    })
    postedQuestId = q0.id
    postedQuestN = q0.n

    const deadline = Date.now() + 25 * 60_000
    while (!done && !fatalError && Date.now() < deadline) {
      quests.tick()
      await Bun.sleep(250)
    }

    // Pause all quests right away so no builder starts and no cut parts are planned.
    for (const q of store.all("quest").filter(x => x.project === project.id)) {
      if (["posted", "planning", "asking", "working", "judging", "push?"].includes(q.state)) {
        quests.act(q, "pause")
      }
    }

    // Wait briefly for any in-flight turn (if timed out/fatal) to unwind cleanly.
    for (const waitEnd = Date.now() + 5_000; activeTurns > 0 && Date.now() < waitEnd;) {
      await Bun.sleep(50)
    }

    const durationMs = Date.now() - started
    const allQuests = store
      .all("quest")
      .filter(x => x.project === project.id)
      .sort((a, b) => (a.campaign?.order ?? 0) - (b.campaign?.order ?? 0) || a.n - b.n)
    const allTasks = store.all("task").filter(t => allQuests.some(q => q.id === t.quest))
    const orig = allQuests.find(q => q.id === postedQuestId)
    const cutMsg = store
      .all("message")
      .find(m => m.project === project.id && m.id.startsWith(`cut-${postedQuestId}-`))?.text

    const wasCut = !!orig?.part
    const wasPlanned = !wasCut && !!orig?.plan && (orig.before === "working" || orig.before === "asking" || orig.state === "working" || orig.state === "asking")
    const outcome: CaseRunResult["outcome"] = fatalError
      ? "error"
      : wasCut
        ? "cut"
        : wasPlanned
          ? "plan"
          : "stuck"

    const parts: CutPartRow[] = allQuests.map(q => ({
      n: q.n,
      order: q.campaign?.order ?? 0,
      after: q.after ?? [],
      title: q.title,
      goalLength: q.goal.length,
      goal: q.goal,
      hasWords: sameStrList(q.words, expectedWords),
      hasNotes: sameStrList(q.notes, expectedNotes),
      hasCampaign: !!q.campaign?.id && !!q.campaign?.name && q.campaign.order >= 1,
    }))

    const campId = orig?.campaign?.id
    const campName = orig?.campaign?.name
    const ordersValid =
      wasCut &&
      parts.length >= 1 &&
      parts.every((p, idx) => p.order === idx + 1) &&
      allQuests.every(q => q.campaign?.id === campId && q.campaign?.name === campName)

    const checks: RunChecks = {
      wordsOnAllParts: parts.length > 0 && parts.every(p => p.hasWords),
      notesOnAllParts: parts.length > 0 && parts.every(p => p.hasNotes),
      campaignOnAllParts: wasCut ? ordersValid && parts.every(p => p.hasCampaign) : false,
      allPaused: allQuests.length > 0 && allQuests.every(q => q.state === "paused"),
      noBuildersStarted: allTasks.every(t => t.state === "waiting" && !t.run),
      noPartsPlanned: wasCut ? allQuests.every(q => !q.leader && !q.plan && allTasks.filter(t => t.quest === q.id).length === 0) : true,
    }

    let plan: PlanSummary | undefined
    if (wasPlanned && orig?.plan) {
      const qTasks: Task[] = allTasks.filter(t => t.quest === orig.id).sort((a, b) => a.n - b.n)
      const files = distinctFiles(qTasks)
      plan = {
        summary: orig.plan.summary,
        tasksCount: qTasks.length,
        filesCount: files.length,
        files,
        tasks: qTasks.map(t => ({ n: t.n, title: t.title, role: t.role ?? "builder", files: t.files ?? [] })),
      }
    }

    let ok = false
    let reason: string | undefined
    if (fatalError) {
      reason = fatalError
    } else if (!done) {
      reason = "Timed out waiting for Leader to finish planning or cutting."
    } else if (caseKind === "big") {
      const errs: string[] = []
      if (!wasCut) errs.push(`big wish was not cut (outcome=${outcome}${orig?.why ? `: ${orig.why}` : ""})`)
      else if (parts.length < SPLIT_MIN || parts.length > SPLIT_MAX) {
        errs.push(`cut into ${parts.length} parts, expected ${SPLIT_MIN} to ${SPLIT_MAX}`)
      }
      if (!checks.wordsOnAllParts) errs.push("words missing on one or more parts")
      if (!checks.notesOnAllParts) errs.push("notes missing on one or more parts")
      if (!checks.campaignOnAllParts) errs.push("campaign missing or invalid order on one or more parts")
      if (!checks.allPaused) errs.push("not all quests paused")
      if (!checks.noBuildersStarted) errs.push("a builder task started")
      if (!checks.noPartsPlanned) errs.push("a cut part started planning")
      ok = errs.length === 0
      if (!ok) reason = errs.join("; ")
    } else {
      const errs: string[] = []
      if (wasCut) errs.push(`small wish was unexpectedly cut into ${parts.length} parts`)
      else if (!wasPlanned) errs.push(`small wish was not planned (outcome=${outcome}${orig?.why ? `: ${orig.why}` : ""})`)
      if (!checks.allPaused) errs.push("quest was not paused after plan")
      if (!checks.noBuildersStarted) errs.push("a builder task started")
      ok = errs.length === 0
      if (!ok) reason = errs.join("; ")
    }

    const table = formatPartsTable(parts)

    mkdirSync(rawDir, { recursive: true })
    const rawFile = join(rawDir, `${caseKind}-r${runNum}.json`)
    writeFileSync(
      rawFile,
      JSON.stringify(
        {
          case: caseKind,
          run: runNum,
          model: modelSpec,
          commit,
          wish: wishText,
          outcome,
          ok,
          reason,
          durationMs,
          leaderTurns: callLogs.length,
          checks,
          campaign: campId && campName ? { id: campId, name: campName } : undefined,
          cutMessage: cutMsg,
          parts,
          plan,
          quests: allQuests,
          tasks: allTasks,
          calls: callLogs,
        },
        null,
        2,
      ),
    )

    return {
      case: caseKind,
      run: runNum,
      model: modelSpec,
      commit,
      outcome,
      ok,
      reason,
      durationMs,
      leaderTurns: callLogs.length,
      campaign: campId && campName ? { id: campId, name: campName } : undefined,
      cutMessage: cutMsg,
      parts,
      plan,
      checks,
      table,
      rawFile,
    }
  } finally {
    stopListen()
    server.stop(true)
    clearInterval(renew)
  }
}

// --- Isolated subprocess launcher ---

async function spawnWorker(
  caseKind: CaseKind,
  runNum: number,
  model: string,
  commit: string,
  wishText: string,
  rawDir: string,
  realHome: string,
): Promise<CaseRunResult> {
  const tmp = mkdtempSync("/tmp/ichor-cut-")
  const resultFile = join(tmp, "result.json")
  const wishFile = join(tmp, "wish.txt")
  writeFileSync(wishFile, wishText)
  try {
    // Explicit allowlist env: temporary HOME/ICHOR_HOME/T3CODE_HOME and TS_KEY unset.
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: tmp,
      ICHOR_HOME: join(tmp, "ichor"),
      T3CODE_HOME: join(tmp, "t3"),
      ICHOR_CUT_ROOT: tmp,
      ICHOR_CUT_REAL_HOME: realHome,
      ICHOR_CUT_RESULT: resultFile,
    }
    for (const k of [
      "XDG_CONFIG_HOME",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_BASE_URL",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "SSL_CERT_FILE",
      "NODE_EXTRA_CA_CERTS",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NO_PROXY",
    ]) {
      if (process.env[k]) env[k] = process.env[k]!
    }
    const child = Bun.spawn(
      [
        process.execPath,
        import.meta.path,
        "--worker-case",
        caseKind,
        "--worker-run",
        String(runNum),
        "--worker-wish-file",
        wishFile,
        "--model",
        model,
        "--commit",
        commit,
        "--raw",
        rawDir,
      ],
      {
        cwd: REPO_ROOT,
        stdout: "pipe",
        stderr: "pipe",
        env,
      },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (existsSync(resultFile)) {
      return JSON.parse(readFileSync(resultFile, "utf8")) as CaseRunResult
    }
    throw new Error(`Worker exited with code ${code}: ${(stderr || stdout).trim().slice(0, 600)}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

// --- Entrypoint ---

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(usage())
    process.exit(0)
  }

  // Worker mode (runs inside isolated tmpdir).
  if (opts.workerCase && opts.workerRun !== undefined && opts.workerWishFile) {
    const wishText = readFileSync(opts.workerWishFile, "utf8")
    const res = await runWorker(opts.workerCase, opts.workerRun, opts.model, opts.commit, wishText, opts.rawDir!)
    writeFileSync(process.env.ICHOR_CUT_RESULT!, JSON.stringify(res))
    process.exit(0)
  }

  // Coordinator mode.
  if (!["big", "small", "both"].includes(opts.only)) {
    console.error(`Invalid --only value "${opts.only}". Use big, small, or both.`)
    process.exit(2)
  }
  if (!Number.isInteger(opts.runs) || opts.runs < 1) {
    console.error(`Invalid --runs value "${opts.runs}". Must be a positive integer.`)
    process.exit(2)
  }

  // Verify commit exists in this repository before starting.
  const resolvedCommit = gitRev(REPO_ROOT, opts.commit)
  if (resolvedCommit === "unknown") {
    console.error(`Commit "${opts.commit}" was not found in ${REPO_ROOT}.`)
    process.exit(2)
  }

  const bigWish = opts.wish ? readFileSync(resolve(opts.wish), "utf8").trim() : DEFAULT_BIG_WISH
  if (!bigWish) {
    console.error(`Wish file "${opts.wish}" is empty.`)
    process.exit(2)
  }

  const realHome = process.env.HOME ?? "/tmp"
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)
  const rawDir = resolve(opts.rawDir ?? join(realHome, ".cache", "ichor-cut", `${stamp}-${resolvedCommit}`))
  if (rawDir === REPO_ROOT || rawDir.startsWith(`${REPO_ROOT}/`)) {
    console.error(`Raw answers folder must be outside the repository: ${rawDir}`)
    process.exit(2)
  }
  mkdirSync(rawDir, { recursive: true })

  const jobs: { caseKind: CaseKind; run: number; wish: string }[] = []
  if (opts.only === "big" || opts.only === "both") {
    for (let r = 1; r <= opts.runs; r++) jobs.push({ caseKind: "big", run: r, wish: bigWish })
  }
  if (opts.only === "small" || opts.only === "both") {
    for (let r = 1; r <= opts.runs; r++) jobs.push({ caseKind: "small", run: r, wish: SMALL_WISH })
  }

  console.log(`Model:       ${opts.model}`)
  console.log(`Checkout:    ${resolvedCommit} (${opts.commit})`)
  console.log(`Engine:      ${REPO_ROOT} (${gitRev(REPO_ROOT)})`)
  console.log(`Raw answers: ${rawDir}`)

  const results: CaseRunResult[] = []
  for (const job of jobs) {
    const res = await spawnWorker(job.caseKind, job.run, opts.model, opts.commit, job.wish, rawDir, realHome)
    results.push(res)
    printRunReport(res)
  }

  const allOk = results.every(r => r.ok)
  const payload = {
    model: opts.model,
    commit: resolvedCommit,
    engineRev: gitRev(REPO_ROOT),
    rawDir,
    ok: allOk,
    runs: results,
  }
  if (opts.jsonOut) {
    const outPath = resolve(opts.jsonOut)
    writeFileSync(outPath, JSON.stringify(payload, null, 2))
    console.log(`\nJSON written: ${outPath}`)
  }

  process.exit(allOk ? 0 : 1)
}

await main()
