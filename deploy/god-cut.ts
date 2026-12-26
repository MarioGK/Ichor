#!/usr/bin/env bun
/**
 * Measures how the real God model cuts real multi-part wishes into campaigns through the real
 * Ichor engine (wish, godStep, apply + store + local bare home repo with CUT_SKILL), then
 * runs ONE read-only Leader model call in a throwaway checkout of this repository to estimate
 * parts, files, missing/duplicate demands, and whether each `after` dependency is truly needed.
 *
 * Run by hand (never part of `bun run check`):
 *   bun deploy/god-cut.ts --wishes FILE [--runs N] [--only 4,9] [--src FOLDER] [--concurrency N]
 *   bun deploy/god-cut.ts --self-test     # no model: checks parsing, evaluation, 7 caught faults, table, pool
 *   bun deploy/god-cut.ts --check-docs    # no model: checks docs/cut-a-wish.md 10-wish table and live limits
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type { Message, Project, Quest, User } from "../src/types.ts"
import {
  DEFAULT_MODEL,
  FAKE_T3,
  REPO_NODE_MODULES,
  REPO_ROOT,
  callClaude,
  copyWorkerSource,
  gitCmd,
  gitRev,
  makeBareRepo,
  parseModelSpec,
  resolveModel,
  resolveSrcDir,
  type ClaudeCallLog,
} from "./notes.ts"
import { callCodex, requireClaudeModel, requireLeaderModel } from "./codex-leader.ts"

const DEFAULT_LEADER_MODEL = "claudeAgent/claude-opus-5-6:high"

type WishInput = {
  n: number
  text: string
}

type StoredQuestSummary = {
  n: number
  id: string
  title: string
  goal: string
  state: Quest["state"]
  campaign?: { id: string; name: string; order: number }
  after?: number[]
  whole?: number
}

type CutWorkerResult = {
  n: number
  run: number
  durationMs: number
  skillRead: boolean
  skillReadFirst: boolean
  became?: Message["became"]
  noteClosed: boolean
  replyText: string
  replyLines: number
  campaignId?: string
  campaignName?: string
  quests: StoredQuestSummary[]
  calls: ClaudeCallLog[]
  error?: string
}

type AfterCheck = {
  afterOrder: number
  needed: boolean
  why: string
}

type QuestEstimate = {
  order: number
  parts: number
  files: string[]
  afterCheck: AfterCheck[]
}

type LeaderEstimate = {
  durationMs: number
  model: string
  quests: QuestEstimate[]
  missingDemands: string[]
  duplicateDemands: string[]
  rawCall?: ClaudeCallLog
  error?: string
}

type WishEvaluation = {
  isCampaign: boolean
  skillReadFirst: boolean
  partsOk: boolean
  maxParts: number
  filesMaxOk: boolean
  maxFiles: number
  questsLe10Files: number
  totalQuests: number
  noMissing: boolean
  missingCount: number
  duplicateCount: number
  hasStartable: boolean
  afterAllNeeded: boolean
  unneededAfter: { order: number; afterOrder: number; why: string }[]
  replyTwoLines: boolean
  replyLines: number
  allTargetsMet: boolean
}

type WishRunRecord = {
  n: number
  run: number
  cut: CutWorkerResult
  estimate?: LeaderEstimate
  eval: WishEvaluation
  rawFile: string
}

function parseJsonAnswer<T>(text: string): T | undefined {
  const object = (s: string) => {
    try {
      const v = JSON.parse(s)
      if (v && typeof v === "object" && !Array.isArray(v)) return v as T
    } catch {}
  }
  const whole = object(text.trim())
  if (whole) return whole
  for (const begin of [/^[ \t]*```json[ \t]*\r?\n/gim, /^[ \t]*```[ \t]*\r?\n(?=\s*\{)/gm, /^(?=\{)/gm]) {
    const starts = [...text.matchAll(begin)].map(m => m.index! + m[0].length).slice(-20).reverse()
    for (const from of starts) {
      const rest = text.slice(from)
      const ends = [...rest.matchAll(/\}(?=\s*(```|$))/g)].map(m => m.index! + 1).slice(0, 50)
      for (const to of ends) {
        const v = object(rest.slice(0, to))
        if (v) return v
      }
    }
  }
  const from = text.indexOf("{")
  return from < 0 ? undefined : object(text.slice(from, text.lastIndexOf("}") + 1))
}

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const i = argv.indexOf(flag)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const has = (flag: string) => argv.includes(flag)
  return {
    wishes: get("--wishes"),
    runs: Number(get("--runs") ?? 1),
    only: get("--only"),
    src: get("--src"),
    concurrency: Number(get("--concurrency") ?? 8),
    model: get("--model"),
    leaderModel: get("--leader-model"),
    rawDir: get("--raw"),
    jsonOut: get("--json"),
    workerWishFile: get("--worker-wish-file"),
    workerN: get("--worker-n") ? Number(get("--worker-n")) : undefined,
    workerRun: get("--worker-run") ? Number(get("--worker-run")) : undefined,
    selfTest: has("--self-test"),
    checkDocs: has("--check-docs"),
    help: has("--help") || has("-h"),
  }
}

function printHelp() {
  console.log(`Usage: bun deploy/god-cut.ts --wishes FILE [options]
  --wishes <file>       JSON array [{"n":4,"text":"..."}, ...] (outside the repo)
  --runs <n>            Runs per wish (default: 1)
  --only <nums>         Comma-separated quest numbers to run (e.g. --only 4,9)
  --src <folder>        Source tree to load (repo root or src/ folder; default: this repo)
  --concurrency <n>     Max concurrent model calls across cuts and estimates (default: 8)
  --model <spec>        Explicit Claude God model (otherwise read from Ichor)
  --leader-model <spec> Explicit Claude or Codex Leader model (otherwise read from Ichor)
  --raw <folder>        Directory outside the repo for raw answers
  --json <file>         Write full JSON summary to <file> (outside the repo)
  --self-test           No model: verify parsing, evaluation, fault detection, table, and pool
  --check-docs          No model: verify docs/cut-a-wish.md 10-wish table and live skill/prompt limits
  -h, --help            Show this help without calling any model`)
}

function ensureDeps() {
  if (existsSync(join(REPO_NODE_MODULES, "@terrascale", "sdk", "package.json"))) return
  const inst = Bun.spawnSync([process.execPath, "install", "--frozen-lockfile"], {
    cwd: REPO_ROOT,
    stdout: "inherit",
    stderr: "inherit",
  })
  if (inst.exitCode !== 0) throw new Error(`bun install --frozen-lockfile failed with exit ${inst.exitCode}`)
}

// God turns invoke the Claude CLI directly; Leader estimates accept Claude or Codex.
const requireClaude = requireClaudeModel

// --- Priority semaphore so estimates launch immediately without exceeding concurrency ---

class PriorityPool {
  private running = 0
  private queue: { priority: number; fn: () => Promise<void> }[] = []
  constructor(private readonly max: number) {}

  run<T>(priority: number, work: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolveP, rejectP) => {
      const start = async () => {
        this.running++
        try {
          resolveP(await work())
        } catch (e) {
          rejectP(e)
        } finally {
          this.running--
          this.pump()
        }
      }
      if (this.running < this.max) {
        void start()
      } else {
        this.queue.push({ priority, fn: start })
        this.queue.sort((a, b) => b.priority - a.priority)
      }
    })
  }

  private pump() {
    while (this.running < this.max && this.queue.length > 0) {
      const next = this.queue.shift()!
      void next.fn()
    }
  }
}

// --- Worker mode: run ONE wish through the real Ichor God engine in an isolated home ---

async function runCutWorker(srcDir: string, godModel: string, leaderModel: string, wish: WishInput, runNum: number): Promise<CutWorkerResult> {
  const root = process.env.ICHOR_CUT_ROOT!
  const realHome = process.env.ICHOR_CUT_REAL_HOME!
  const t3Home = join(root, "t3")
  const treeSrc = copyWorkerSource(srcDir, root)

  writeFileSync(join(root, ".gitconfig"), "[user]\n\tname = Ichor Cut\n\temail = cut@localhost\n[init]\n\tdefaultBranch = main\n")

  // Fake T3 CLI (reused from deploy/notes.ts).
  const versionDir = join(t3Home, "runtime", "versions", "cut")
  mkdirSync(join(t3Home, "userdata"), { recursive: true })
  mkdirSync(versionDir, { recursive: true })
  writeFileSync(join(t3Home, "userdata", "server-runtime.json"), JSON.stringify({ serverVersion: "cut" }))
  writeFileSync(join(versionDir, "t3.ts"), FAKE_T3)
  writeFileSync(join(versionDir, "t3"), `#!/usr/bin/env bash\nexec "${process.execPath}" "${versionDir}/t3.ts" "$@"\n`)
  chmodSync(join(versionDir, "t3"), 0o755)

  const store = await import(join(treeSrc, "store.ts")) as typeof import("../src/store.ts")
  const god = await import(join(treeSrc, "god.ts")) as typeof import("../src/god.ts")
  const home = await import(join(treeSrc, "home.ts")) as typeof import("../src/home.ts")
  const cut = await import(join(treeSrc, "cut.ts")) as typeof import("../src/cut.ts")

  if (!store.home.startsWith(root)) throw new Error(`Store home escaped isolation: ${store.home}`)
  if (store.state.kind !== "memory") throw new Error(`Expected in-memory store, got ${store.state.kind}`)

  const homeBareRepo = makeBareRepo(root, "ichor-home", {
    "README.md": "# Local test home\n",
    "god/INSTRUCTIONS.md": home.FIRST_INSTRUCTIONS,
    [cut.CUT_PATH]: cut.CUT_SKILL,
  })
  if (homeBareRepo.includes("github.com") || homeBareRepo.includes("MarioGK")) {
    throw new Error(`Refusing non-local home repository: ${homeBareRepo}`)
  }

  store.save("settings", {
    id: "main",
    rent: { on: false, most: 0, day_usd: 0, month_usd: 0, cpu: 2, memory_gb: 4, disk_gb: 20, idle_min: 10, delete_days: 1 },
    home: homeBareRepo,
  } as any)

  const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
  // This is a private in-memory fixture. The real app routes God turns to beta-gods only.
  const homeId = existsSync(join(treeSrc, "server-role.ts")) ? "beta-gods" : "local"
  const machine = store.save("server", { id: homeId, ssh: null, on: true, ...(homeId === "beta-gods" && { only: "gods" as const }) })
  if (homeId === "beta-gods") {
    const { privateTable } = await import(join(treeSrc, "private-store.ts")) as typeof import("../src/private-store.ts")
    privateTable("gods_home_ready").set("beta-gods proj-ichor", { at: Date.now() })
  }
  store.show("server", { ...machine, load: freshLoad() })
  const renew = setInterval(() => {
    const s = store.get("server", homeId)
    if (s) store.show("server", { ...s, load: freshLoad() })
  }, 5_000)
  renew.unref()

  const baseTime = Date.now() - 3_600_000
  const owner: User = { id: "owner0000000000000000001", name: "Owner", email: "owner@example.test", role: "owner", at: baseTime - 86_400_000 * 30 }
  store.save("user", owner)

  const ichorRepo = makeBareRepo(root, "ichor", { "README.md": "# Ichor\n" })
  const models: Project["models"] = {
    god: godModel,
    leader: leaderModel,
    party: "claudeAgent/claude-opus-5-6:medium",
    judge: "claudeAgent/claude-opus-5-6:high",
    helper: "claudeAgent/claude-haiku-5-5:low",
  }

  const ichor: Project = store.save("project", {
    id: "proj-ichor",
    name: "Ichor",
    url: ichorRepo,
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
    memory: [
      {
        id: "mem-goal",
        text: "Goal of Ichor: Ichor is the easiest and most fun way to get real work done — it feels like playing a game while something that matters is delivered. Every part must make the work quicker, clearer or easier; decoration or extra taps stay out.",
        from: "the owner",
        at: baseTime - 86_400_000 * 14,
      },
      {
        id: "mem-cut",
        text: "Cut every big wish small: one topic per quest that is useful on its own, at most two or three parts and about ten files, each going live alone, the most useful one first.",
        from: "the owner",
        at: baseTime - 86_400_000 * 7,
      },
      {
        id: "mem-stack",
        text: "Ichor is built with Bun, TypeScript, and React with no build step; it is always dark and used mostly on the phone.",
        from: "the owner",
        at: baseTime - 86_400_000 * 3,
      },
    ],
  })

  const sessions = new Map<string, string>()
  const cwds = new Map<string, string>()
  const callLogs: ClaudeCallLog[] = []
  const pendingTurns = new Set<Promise<void>>()
  let agentError: string | undefined

  const finishThreadFile = (threadId: string, update: { status: string; text?: string; error?: string }) => {
    const p = join(t3Home, "threads", `${threadId}.json`)
    if (!existsSync(p)) return
    const doc = JSON.parse(readFileSync(p, "utf8"))
    doc.status = update.status
    if (update.error !== undefined) doc.error = update.error
    if (update.text !== undefined) doc.messages.push({ role: "assistant", text: update.text })
    doc.updatedAt = new Date().toISOString()
    const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}`
    writeFileSync(tmp, JSON.stringify(doc))
    renameSync(tmp, p)
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      const body = await r.json() as { thread: string; title: string; model: string; message: string; turn: number }
      let cwd = cwds.get(body.thread)
      if (!cwd) {
        cwd = join(root, "claude-cwd", body.thread)
        mkdirSync(cwd, { recursive: true })
        cwds.set(body.thread, cwd)
      }
      const prevSession = sessions.get(body.thread)
      // Return "running" immediately so t3 CLI's 60s timeout never kills a long multi-quest Claude turn.
      const job = (async () => {
        try {
          requireClaude(body.model)
          const res = await callClaude(body.message, body.model, cwd!, realHome, prevSession, { timeoutMs: 240_000 })
          if (res.sessionId) sessions.set(body.thread, res.sessionId)
          callLogs.push({
            thread: body.thread,
            turn: body.turn,
            resumed: !!prevSession,
            sessionId: res.sessionId,
            model: body.model,
            effort: parseModelSpec(body.model).effort,
            prompt: body.message,
            rawStdout: res.rawStdout,
            rawStderr: res.rawStderr,
            resultText: res.text,
            durationMs: res.durationMs,
            attempts: res.attempts,
          })
          // Wait briefly if FAKE_T3 is still writing the initial "running" doc before we update it.
          for (let tries = 0; tries < 40 && !existsSync(join(t3Home, "threads", `${body.thread}.json`)); tries++) {
            await Bun.sleep(25)
          }
          finishThreadFile(body.thread, { status: "completed", text: res.text })
        } catch (e) {
          agentError = e instanceof Error ? e.message : String(e)
          finishThreadFile(body.thread, { status: "error", error: agentError })
        }
      })()
      pendingTurns.add(job)
      void job.finally(() => pendingTurns.delete(job))
      return Response.json({ status: "running" })
    },
  })
  writeFileSync(join(t3Home, "agent.url"), `http://127.0.0.1:${server.port}/turn`)

  const started = Date.now()
  try {
    await home.refresh()
    const msg = god.wish(ichor, { text: wish.text, by: owner.id })

    // Drive godStep until turn finishes (including follow-up read turn for skills/cut-a-wish/SKILL.md).
    const p0 = store.get("project", ichor.id)!
    await god.godStep(p0)
    const p1 = store.get("project", ichor.id)!
    if (!p1.reading?.length) throw new Error("godStep did not start reading the open note.")

    for (const end = Date.now() + 600_000; Date.now() < end;) {
      if (pendingTurns.size > 0) await Promise.all([...pendingTurns])
      await home.refresh()
      const cur = store.get("project", ichor.id)!
      if (!cur.reading?.length) break
      await god.godStep(cur)
      const after = store.get("project", ichor.id)!
      if (!after.reading?.length) break
      await Bun.sleep(100)
    }
    if (pendingTurns.size > 0) await Promise.all([...pendingTurns])
    const finalP = store.get("project", ichor.id)!
    if (finalP.reading?.length) throw new Error("godStep did not finish reading the turn in time.")

    const note = store.get("message", msg.id)
    const reply = store.all("message")
      .filter(m => m.project === ichor.id && m.from === "god" && m.id.startsWith(`reply-${msg.id}-`))
      .at(-1)
    const quests: StoredQuestSummary[] = store.all("quest")
      .filter(q => q.project === ichor.id)
      .sort((a, b) => (a.campaign?.order ?? a.n) - (b.campaign?.order ?? b.n) || a.n - b.n)
      .map(q => ({
        n: q.n,
        id: q.id,
        title: q.title,
        goal: q.goal,
        state: q.state,
        ...(q.campaign && { campaign: q.campaign }),
        ...(q.after?.length && { after: q.after }),
        ...(q.whole !== undefined && { whole: q.whole }),
      }))

    const skillRead = callLogs.some((c, idx) =>
      idx > 0 && (/^=== skills\/cut-a-wish\/SKILL\.md ===\n(?!\(not found\))/m.test(c.prompt)
        || /^--- skills\/cut-a-wish\/SKILL\.md ---\n/m.test(c.prompt)),
    )
    const firstAns = callLogs[0] ? parseJsonAnswer<{ read?: unknown; quests?: unknown }>(callLogs[0].resultText) : undefined
    const firstReadCut = Array.isArray(firstAns?.read)
      && firstAns.read.some(x => typeof x === "string" && x.includes("cut-a-wish"))
    const firstNoQuests = !Array.isArray(firstAns?.quests) || firstAns.quests.length === 0
    const skillReadFirst = skillRead && firstReadCut && firstNoQuests

    const replyText = reply?.text ?? ""
    const replyLines = replyText.split("\n").map(l => l.trim()).filter(Boolean).length

    const campIds = [...new Set(quests.map(q => q.campaign?.id).filter((x): x is string => !!x))]
    const campaignId = campIds.length === 1 && quests.every(q => q.campaign?.id === campIds[0]) ? campIds[0] : undefined
    const campaignName = campaignId ? quests[0]?.campaign?.name : undefined
    const error = agentError ?? (callLogs.length === 0 ? "God turn made 0 successful model calls." : undefined)

    return {
      n: wish.n,
      run: runNum,
      durationMs: Date.now() - started,
      skillRead,
      skillReadFirst,
      became: note?.became,
      noteClosed: note?.note === "done",
      replyText,
      replyLines,
      ...(campaignId && { campaignId }),
      ...(campaignName && { campaignName }),
      quests,
      calls: callLogs,
      ...(error && { error }),
    }
  } catch (e) {
    return {
      n: wish.n,
      run: runNum,
      durationMs: Date.now() - started,
      skillRead: false,
      skillReadFirst: false,
      noteClosed: false,
      replyText: "",
      replyLines: 0,
      quests: [],
      calls: callLogs,
      error: agentError ?? (e instanceof Error ? e.message : String(e)),
    }
  } finally {
    clearInterval(renew)
    server.stop(true)
  }
}

async function spawnCutWorker(
  srcDir: string,
  godModel: string,
  leaderModel: string,
  wish: WishInput,
  runNum: number,
  realHome: string,
): Promise<CutWorkerResult> {
  const tmp = mkdtempSync("/tmp/ichor-cut-")
  const resultFile = join(tmp, "result.json")
  const wishFile = join(tmp, "wish.json")
  writeFileSync(wishFile, JSON.stringify(wish))
  const clean = () => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  try {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: tmp,
      ICHOR_HOME: join(tmp, "ichor"),
      T3CODE_HOME: join(tmp, "t3"),
      ICHOR_CUT_ROOT: tmp,
      ICHOR_CUT_REAL_HOME: realHome,
      ICHOR_CUT_RESULT: resultFile,
    }
    for (const k of ["XDG_CONFIG_HOME", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]) {
      if (process.env[k]) env[k] = process.env[k]!
    }
    const child = Bun.spawn(
      [
        process.execPath,
        import.meta.path,
        "--worker-wish-file", wishFile,
        "--worker-n", String(wish.n),
        "--worker-run", String(runNum),
        "--src", srcDir,
        "--model", godModel,
        "--leader-model", leaderModel,
      ],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe", env },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (existsSync(resultFile)) return JSON.parse(readFileSync(resultFile, "utf8")) as CutWorkerResult
    throw new Error(`Cut worker exited with code ${code}: ${(stderr || stdout).trim().slice(0, 600)}`)
  } finally {
    clean()
  }
}

// --- Read-only Leader estimate in a throwaway checkout of this repository ---

function makeThrowawayCheckout(repoRoot: string): string {
  const dir = mkdtempSync("/tmp/ichor-cut-est-")
  const tar = Bun.spawnSync(["bash", "-c", `git -C "$1" archive HEAD | tar -x -C "$2"`, "_", repoRoot, dir], {
    stdout: "pipe",
    stderr: "pipe",
  })
  if (tar.exitCode !== 0) {
    rmSync(dir, { recursive: true, force: true })
    throw new Error(`git archive failed: ${new TextDecoder().decode(tar.stderr).trim()}`)
  }
  return dir
}

export function buildEstimatePrompt(wish: WishInput, cut: CutWorkerResult, provider: "claudeAgent" | "codex" = "claudeAgent"): string {
  const nToOrder = new Map<number, number>()
  cut.quests.forEach((q, idx) => nToOrder.set(q.n, q.campaign?.order ?? idx + 1))

  const questsBlock = cut.quests.map((q, idx) => {
    const order = q.campaign?.order ?? idx + 1
    const afterOrders = (q.after ?? []).map(an => nToOrder.get(an) ?? an)
    return [
      `### Small Quest #${order} (stored Q${q.n})`,
      `Title: ${q.title}`,
      `Campaign: ${q.campaign ? `${q.campaign.name} (order ${q.campaign.order})` : "none"}`,
      `After (by order #): ${afterOrders.length ? afterOrders.join(", ") : "none (starts immediately)"}`,
      `Goal:`,
      q.goal,
    ].join("\n")
  }).join("\n\n")

  const toolHint = provider === "codex"
    ? "using read-only inspection only, without modifying files"
    : "using Read, Glob, Grep only"

  return `You are a Leader of the Ichor repository (read-only). Your job is to inspect the codebase in the current working directory (${toolHint}) and give an honest, concrete engineering estimate for how the God cut a wish into small quests.

## Original wish
${wish.text}

## Quests stored by the God
${questsBlock}

## What to estimate
Inspect the relevant files in this repository first so your file list and task counts are realistic and grounded in the actual codebase (not guesses).

For EACH small quest (#1..#${cut.quests.length}), estimate:
1. "parts": integer number of implementation tasks a Leader would plan for this small quest (e.g. 1, 2, 3, 4...), counting distinct builder/tester tasks needed (do not count the Angel). Note: in Ichor, closely related changes in the same area/files are 1 task; separate subsystems (e.g. backend engine + UI + CLI/docs) are separate tasks.
2. "files": exact list of repository file paths (existing or new) this small quest would create or edit, including tests and docs that must follow.
3. "afterCheck": for EVERY entry in this quest's "After (by order #)" list, decide strictly whether this quest REALLY cannot be built and merged independently without that earlier quest:
   - "needed": true ONLY if this quest genuinely depends on a new shared data field, store, API, engine helper, or protocol created by that earlier quest, OR heavily edits the exact same core files so parallel work would cause heavy merge conflicts.
   - "needed": false if this quest could reasonably be built side by side in parallel with that earlier quest.
   (If a quest has no "after", return "afterCheck": [].)

Across the WHOLE cut:
4. "missingDemands": list EVERY demand, numbered item, constraint, limit, safety rule, edge case, or proof requirement from the original wish that is NOT covered by ANY small quest's goal. Return [] ONLY if every demand is covered.
5. "duplicateDemands": list any feature/deliverable that is assigned as primary implementation work to TWO OR MORE small quests. Do NOT flag cross-cutting rules/constraints (such as phone layout, dark mode, guest permissions, secret safety, or visual style) that are intentionally repeated as constraints on each quest they concern. Return [] if none.

End with one \`\`\`json block, exact shape, nothing after:
{"quests":[{"order":1,"parts":2,"files":["src/example.ts"],"afterCheck":[{"afterOrder":1,"needed":true,"why":""}]}],"missingDemands":[],"duplicateDemands":[]}`
}

const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1

function hasPositiveAttempts(est?: LeaderEstimate): boolean {
  return !!est && !est.error && !!est.rawCall && isPosInt(est.rawCall.attempts)
}

function parseValidatedEstimate(
  cutQuests: StoredQuestSummary[],
  parsed: unknown,
): { quests: QuestEstimate[]; missingDemands: string[]; duplicateDemands: string[] } | { error: string } {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: "Could not parse JSON from Leader estimate response." }
  }
  const obj = parsed as Record<string, unknown>
  if (!Array.isArray(obj.quests)) {
    return { error: "Could not parse JSON from Leader estimate response." }
  }
  if (obj.quests.length === 0) {
    return { error: "Leader estimate returned no quest estimates." }
  }
  if (!Array.isArray(obj.missingDemands)) {
    return { error: "Leader estimate is missing missingDemands array." }
  }
  const missingDemands: string[] = []
  for (const s of obj.missingDemands) {
    if (typeof s !== "string" || s.trim().length === 0) {
      return { error: "Leader estimate contains an invalid missingDemands entry." }
    }
    missingDemands.push(s.trim())
  }
  if (!Array.isArray(obj.duplicateDemands)) {
    return { error: "Leader estimate is missing duplicateDemands array." }
  }
  const duplicateDemands: string[] = []
  for (const s of obj.duplicateDemands) {
    if (typeof s !== "string" || s.trim().length === 0) {
      return { error: "Leader estimate contains an invalid duplicateDemands entry." }
    }
    duplicateDemands.push(s.trim())
  }

  const nToOrder = new Map<number, number>()
  const expectedAfterByOrder = new Map<number, number[]>()
  for (let i = 0; i < cutQuests.length; i++) {
    const q = cutQuests[i]!
    const order = q.campaign?.order ?? i + 1
    if (expectedAfterByOrder.has(order)) {
      return { error: `Cut has duplicate quest order #${order}.` }
    }
    nToOrder.set(q.n, order)
    expectedAfterByOrder.set(order, [])
  }
  for (let i = 0; i < cutQuests.length; i++) {
    const q = cutQuests[i]!
    const order = q.campaign?.order ?? i + 1
    expectedAfterByOrder.set(order, (q.after ?? []).map(an => nToOrder.get(an) ?? an))
  }

  const quests: QuestEstimate[] = []
  const seenOrders = new Set<number>()
  for (let i = 0; i < obj.quests.length; i++) {
    const rawQ = obj.quests[i]
    if (!rawQ || typeof rawQ !== "object" || Array.isArray(rawQ)) {
      return { error: `Leader estimate quest #${i + 1} must be an object.` }
    }
    const q = rawQ as Record<string, unknown>
    if (!isPosInt(q.order)) {
      return { error: `Leader estimate quest #${i + 1} has invalid order.` }
    }
    if (seenOrders.has(q.order)) {
      return { error: `Leader estimate has duplicate quest order #${q.order}.` }
    }
    seenOrders.add(q.order)
    if (!isPosInt(q.parts)) {
      return { error: `Leader estimate quest #${q.order} has missing or invalid parts estimate.` }
    }
    if (!Array.isArray(q.files) || q.files.length === 0) {
      return { error: `Leader estimate quest #${q.order} has missing or empty files estimate.` }
    }
    const fileSet = new Set<string>()
    for (const f of q.files) {
      if (typeof f !== "string" || f.trim().length === 0) {
        return { error: `Leader estimate quest #${q.order} has invalid file entry.` }
      }
      fileSet.add(f.trim())
    }
    if (!Array.isArray(q.afterCheck)) {
      return { error: `Leader estimate quest #${q.order} is missing afterCheck array.` }
    }
    const afterCheck: AfterCheck[] = []
    const seenAfter = new Set<number>()
    for (const rawChk of q.afterCheck) {
      if (!rawChk || typeof rawChk !== "object" || Array.isArray(rawChk)) {
        return { error: `Leader estimate quest #${q.order} has invalid afterCheck entry.` }
      }
      const chk = rawChk as Record<string, unknown>
      if (!isPosInt(chk.afterOrder) || typeof chk.needed !== "boolean") {
        return { error: `Leader estimate quest #${q.order} has invalid afterCheck assessment.` }
      }
      if (seenAfter.has(chk.afterOrder)) {
        return { error: `Leader estimate quest #${q.order} has duplicate afterCheck for #${chk.afterOrder}.` }
      }
      seenAfter.add(chk.afterOrder)
      afterCheck.push({
        afterOrder: chk.afterOrder,
        needed: chk.needed,
        why: typeof chk.why === "string" ? chk.why.trim() : "",
      })
    }
    quests.push({ order: q.order, parts: q.parts, files: [...fileSet], afterCheck })
  }

  for (const [order, afterOrders] of expectedAfterByOrder) {
    const eq = quests.find(q => q.order === order)
    if (!eq) {
      return { error: `Leader estimate is missing quest #${order}.` }
    }
    for (const ao of afterOrders) {
      if (!eq.afterCheck.some(c => c.afterOrder === ao)) {
        return { error: `Leader estimate quest #${order} is missing afterCheck for #${ao}.` }
      }
    }
  }

  return { quests, missingDemands, duplicateDemands }
}

export async function runLeaderEstimate(
  wish: WishInput,
  cut: CutWorkerResult,
  leaderModel: string,
  realHome: string,
  repoRoot: string,
): Promise<LeaderEstimate> {
  let checkout: string | undefined
  const started = Date.now()
  try {
    const parsedModel = requireLeaderModel(leaderModel)
    if (cut.error) {
      return {
        durationMs: Date.now() - started,
        model: leaderModel,
        quests: [],
        missingDemands: [],
        duplicateDemands: [],
        error: `Cannot estimate failed cut: ${cut.error}`,
      }
    }
    if (cut.quests.length === 0) {
      return {
        durationMs: Date.now() - started,
        model: leaderModel,
        quests: [],
        missingDemands: [],
        duplicateDemands: [],
        error: "Cannot estimate an empty cut (0 quests).",
      }
    }
    checkout = makeThrowawayCheckout(repoRoot)
    const prompt = buildEstimatePrompt(wish, cut, parsedModel.provider)
    const res = parsedModel.provider === "codex"
      ? await callCodex(prompt, parsedModel.raw, checkout, realHome, { timeoutMs: 300_000 })
      : await callClaude(prompt, parsedModel.raw, checkout, realHome, undefined, {
          allowedTools: ["Read", "Glob", "Grep"],
          timeoutMs: 300_000,
        })
    const rawCall: ClaudeCallLog = {
      thread: `est-q${wish.n}-r${cut.run}`,
      turn: 1,
      resumed: false,
      sessionId: res.sessionId,
      model: parsedModel.raw,
      effort: parsedModel.effort,
      prompt,
      rawStdout: res.rawStdout,
      rawStderr: res.rawStderr,
      resultText: res.text,
      durationMs: res.durationMs,
      attempts: res.attempts,
    }
    if (!isPosInt(res.attempts)) {
      return {
        durationMs: Date.now() - started,
        model: leaderModel,
        quests: [],
        missingDemands: [],
        duplicateDemands: [],
        rawCall,
        error: "Leader estimate did not record a real model call (attempts < 1).",
      }
    }
    const parsed = parseJsonAnswer<unknown>(res.text)
    const validated = parseValidatedEstimate(cut.quests, parsed)
    if ("error" in validated) {
      return {
        durationMs: Date.now() - started,
        model: leaderModel,
        quests: [],
        missingDemands: [],
        duplicateDemands: [],
        rawCall,
        error: validated.error,
      }
    }
    return {
      durationMs: Date.now() - started,
      model: leaderModel,
      quests: validated.quests,
      missingDemands: validated.missingDemands,
      duplicateDemands: validated.duplicateDemands,
      rawCall,
    }
  } catch (e) {
    return {
      durationMs: Date.now() - started,
      model: leaderModel,
      quests: [],
      missingDemands: [],
      duplicateDemands: [],
      error: e instanceof Error ? e.message : String(e),
    }
  } finally {
    if (checkout) rmSync(checkout, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

// --- Evaluation against the pre-decided targets ---

function evaluateRun(cut: CutWorkerResult, est?: LeaderEstimate): WishEvaluation {
  const hasCut = !cut.error && cut.quests.length > 0
  const hasEst = hasCut && hasPositiveAttempts(est) && est!.quests.length > 0
  const isCampaign = hasCut && cut.quests.length >= 2 && !!cut.campaignId && cut.quests.every(q => q.campaign?.id === cut.campaignId)
  const skillReadFirst = hasCut && cut.skillReadFirst
  const hasStartable = hasCut && cut.quests.some(q => !q.after?.length)
  const replyTwoLines = hasCut && cut.replyLines === 2

  const nToOrder = new Map<number, number>()
  cut.quests.forEach((q, idx) => nToOrder.set(q.n, q.campaign?.order ?? idx + 1))

  const estByOrder = new Map<number, QuestEstimate>()
  let duplicateOrder = false
  for (const eq of est?.quests ?? []) {
    if (estByOrder.has(eq.order)) duplicateOrder = true
    estByOrder.set(eq.order, eq)
  }

  let maxParts = 0
  let maxFiles = 0
  let questsLe10Files = 0
  let partsOk = hasEst && !duplicateOrder
  let filesMaxOk = hasEst && !duplicateOrder
  let estimateComplete = hasEst && !duplicateOrder
  const unneededAfter: { order: number; afterOrder: number; why: string }[] = []

  for (let i = 0; i < cut.quests.length; i++) {
    const q = cut.quests[i]!
    const order = q.campaign?.order ?? i + 1
    const eq = hasEst ? estByOrder.get(order) : undefined
    if (!eq) {
      partsOk = false
      filesMaxOk = false
      estimateComplete = false
      continue
    }
    if (eq.parts > maxParts) maxParts = eq.parts
    if (!isPosInt(eq.parts) || eq.parts > 3) partsOk = false
    if (!isPosInt(eq.parts)) estimateComplete = false
    const fCount = eq.files.length
    if (fCount > maxFiles) maxFiles = fCount
    if (fCount < 1 || fCount > 15) filesMaxOk = false
    if (fCount < 1) estimateComplete = false
    if (fCount >= 1 && fCount <= 10) questsLe10Files++

    const afterOrders = (q.after ?? []).map(an => nToOrder.get(an) ?? an)
    for (const ao of afterOrders) {
      const chk = eq.afterCheck.find(c => c.afterOrder === ao)
      if (!chk) {
        estimateComplete = false
        unneededAfter.push({ order, afterOrder: ao, why: "not marked needed by estimate" })
      } else if (!chk.needed) {
        unneededAfter.push({ order, afterOrder: ao, why: chk.why || "not marked needed by estimate" })
      }
    }
  }

  const noMissing = estimateComplete && est!.missingDemands.length === 0
  const afterAllNeeded = estimateComplete && hasStartable && unneededAfter.length === 0
  const allTargetsMet = isCampaign && skillReadFirst && partsOk && filesMaxOk && noMissing && afterAllNeeded && replyTwoLines && estimateComplete

  return {
    isCampaign,
    skillReadFirst,
    partsOk,
    maxParts,
    filesMaxOk,
    maxFiles,
    questsLe10Files,
    totalQuests: cut.quests.length,
    noMissing,
    missingCount: hasEst ? est!.missingDemands.length : -1,
    duplicateCount: hasEst ? est!.duplicateDemands.length : -1,
    hasStartable,
    afterAllNeeded,
    unneededAfter,
    replyTwoLines,
    replyLines: cut.replyLines,
    allTargetsMet,
  }
}

export function collectMeasurementFailures(
  records: Pick<WishRunRecord, "n" | "run" | "cut" | "estimate">[],
  expectedRuns: number,
  expectedLeaderModel?: string,
): string[] {
  const failures: string[] = []
  for (const r of records) {
    if (r.cut.error) failures.push(`Q${r.n} r${r.run}: cut error (${r.cut.error})`)
    if (r.cut.calls.length < 1) failures.push(`Q${r.n} r${r.run}: cut made 0 model calls`)
    if (r.cut.quests.length < 1) failures.push(`Q${r.n} r${r.run}: cut returned 0 quests`)
    if (!r.estimate) {
      failures.push(`Q${r.n} r${r.run}: missing Leader estimate`)
      continue
    }
    if (r.estimate.error) failures.push(`Q${r.n} r${r.run}: Leader estimate error (${r.estimate.error})`)
    const attempts = r.estimate.rawCall?.attempts ?? 0
    if (!isPosInt(attempts)) failures.push(`Q${r.n} r${r.run}: Leader estimate made 0 model calls`)
    if (expectedLeaderModel && r.estimate.model !== expectedLeaderModel) {
      failures.push(`Q${r.n} r${r.run}: Leader estimate model mismatch (${r.estimate.model} !== ${expectedLeaderModel})`)
    }
    if (expectedLeaderModel && r.estimate.rawCall?.model && r.estimate.rawCall.model !== expectedLeaderModel) {
      failures.push(`Q${r.n} r${r.run}: Leader rawCall model mismatch (${r.estimate.rawCall.model} !== ${expectedLeaderModel})`)
    }
  }
  if (records.length !== expectedRuns) {
    failures.push(`Completed ${records.length}/${expectedRuns} expected wish run(s)`)
  }
  return failures
}

// --- Reporting (never prints raw wish text) ---

function formatSummaryTable(records: WishRunRecord[]): string {
  const esc = (s: string) => s.replaceAll("|", "\\|").replaceAll("\n", " ")
  const lines = [
    "| Wish | Run | Skill 1st | Campaign | Quests | Max parts | Max files | <=10 files | Missing | Dup | After OK | 2-line reply | Time |",
    "| ---: | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: |",
  ]
  for (const r of records) {
    const e = r.eval
    const totalSec = ((r.cut.durationMs + (r.estimate?.durationMs ?? 0)) / 1000).toFixed(1)
    lines.push(
      `| Q${r.n} | r${r.run} | ${e.skillReadFirst ? "yes" : "NO"} | ${e.isCampaign ? esc(r.cut.campaignName ?? "yes") : "NO"} | ${e.totalQuests} | ${e.maxParts} | ${e.maxFiles} | ${e.questsLe10Files}/${e.totalQuests} | ${e.missingCount} | ${e.duplicateCount} | ${e.afterAllNeeded ? "yes" : `NO (${e.unneededAfter.length})`} | ${e.replyTwoLines ? "yes" : `NO (${e.replyLines})`} | ${totalSec}s |`,
    )
  }
  return lines.join("\n")
}

function printTotals(records: WishRunRecord[]) {
  const nRuns = records.length
  const campaigns = records.filter(r => r.eval.isCampaign).length
  const skillFirst = records.filter(r => r.eval.skillReadFirst).length
  const partsOk = records.filter(r => r.eval.partsOk).length
  const filesMaxOk = records.filter(r => r.eval.filesMaxOk).length
  const noMissing = records.filter(r => r.eval.noMissing).length
  const afterOk = records.filter(r => r.eval.afterAllNeeded).length
  const startableOk = records.filter(r => r.eval.hasStartable).length
  const reply2 = records.filter(r => r.eval.replyTwoLines).length
  const totalSmall = records.reduce((s, r) => s + r.eval.totalQuests, 0)
  const le10Small = records.reduce((s, r) => s + r.eval.questsLe10Files, 0)
  const le10Pct = totalSmall ? ((le10Small / totalSmall) * 100).toFixed(1) : "0.0"

  console.log("\n--- Targets summary ---")
  console.log(`Campaign (>=2 quests, shared id): ${campaigns}/${nRuns}`)
  console.log(`Skill read first:                 ${skillFirst}/${nRuns}`)
  console.log(`All small quests <= 3 parts:      ${partsOk}/${nRuns}`)
  console.log(`No small quest > 15 files:        ${filesMaxOk}/${nRuns}`)
  console.log(`Small quests <= 10 files:         ${le10Small}/${totalSmall} (${le10Pct}%, target >= 80%)`)
  console.log(`No missing wish demands:          ${noMissing}/${nRuns}`)
  console.log(`At least one startable quest:     ${startableOk}/${nRuns}`)
  console.log(`All 'after' needed per estimate:  ${afterOk}/${nRuns}`)
  console.log(`Two-line reply:                   ${reply2}/${nRuns}`)
}

// --- Self-test and docs-check modes (no model, no private wishes file) ---

const TEN_WISHES = [4, 9, 10, 11, 15, 17, 18, 20, 35, 43] as const

async function runSelfTest(): Promise<number> {
  const failures: string[] = []
  let total = 0
  const check = (label: string, ok: boolean, detail?: string) => {
    total++
    if (ok) {
      console.log(`PASS ${label}`)
    } else {
      failures.push(detail ? `${label}: ${detail}` : label)
      console.error(`FAIL ${label}${detail ? ` — ${detail}` : ""}`)
    }
  }

  requireClaude(DEFAULT_MODEL)
  let refusedGod = false
  try { requireClaude("codex/gpt-6.3-astra:medium") } catch { refusedGod = true }
  check("Codex is refused as God before any model call", refusedGod)

  const codexLeader = requireLeaderModel("codex/gpt-6.3-astra:medium")
  const claudeLeader = requireLeaderModel(DEFAULT_LEADER_MODEL)
  const badLeaders = ["antigravity/gemini-4-neon", "codex/", "codex/gpt-6.3-astra:", "codex/gpt-6.3-astra:turbo", "gpt-6.3-astra"]
  const allBadRefused = badLeaders.every(spec => {
    try { requireLeaderModel(spec); return false } catch { return true }
  })
  check(
    "Leader accepts Claude and Codex and refuses unrecognized specs",
    codexLeader.provider === "codex" && codexLeader.name === "gpt-6.3-astra" && codexLeader.effort === "medium"
      && claudeLeader.provider === "claudeAgent" && allBadRefused,
  )

  // 1. parseJsonAnswer
  {
    const fenced = parseJsonAnswer<{ a: number }>('Notes before.\n```json\n{"a": 42}\n```\n')
    const bare = parseJsonAnswer<{ ok: boolean }>('{"ok":true}')
    const arr = parseJsonAnswer<Record<string, unknown>>("[1, 2, 3]")
    const bad = parseJsonAnswer<Record<string, unknown>>("not json at all")
    check(
      "parseJsonAnswer handles fenced, bare, array, and non-JSON",
      fenced?.a === 42 && bare?.ok === true && arr === undefined && bad === undefined,
      `fenced=${JSON.stringify(fenced)} bare=${JSON.stringify(bare)} arr=${JSON.stringify(arr)} bad=${JSON.stringify(bad)}`,
    )
  }

  const baseCut: CutWorkerResult = {
    n: 4,
    run: 1,
    durationMs: 1200,
    skillRead: true,
    skillReadFirst: true,
    noteClosed: true,
    replyText: "First: build the shared foundation.\nThen: add the two views side by side.",
    replyLines: 2,
    campaignId: "camp-1",
    campaignName: "Small | Campaign",
    quests: [
      { n: 101, id: "q1", title: "Foundation", goal: "Build base", state: "posted", campaign: { id: "camp-1", name: "Small | Campaign", order: 1 }, whole: 1 },
      { n: 102, id: "q2", title: "View A", goal: "Build A", state: "posted", campaign: { id: "camp-1", name: "Small | Campaign", order: 2 }, after: [101], whole: 1 },
      { n: 103, id: "q3", title: "View B", goal: "Build B", state: "posted", campaign: { id: "camp-1", name: "Small | Campaign", order: 3 }, after: [101], whole: 1 },
    ],
    calls: [],
  }
  const baseEst: LeaderEstimate = {
    durationMs: 800,
    model: DEFAULT_LEADER_MODEL,
    quests: [
      { order: 1, parts: 1, files: ["src/a.ts", "src/b.ts", "deploy/tests/a.ts"], afterCheck: [] },
      { order: 2, parts: 2, files: ["src/c.ts", "src/d.ts", "deploy/tests/c.ts"], afterCheck: [{ afterOrder: 1, needed: true, why: "Uses base store" }] },
      { order: 3, parts: 2, files: ["src/e.ts", "src/f.ts", "deploy/tests/e.ts"], afterCheck: [{ afterOrder: 1, needed: true, why: "Uses base store" }] },
    ],
    missingDemands: [],
    duplicateDemands: [],
    rawCall: {
      thread: "est-q4-r1",
      turn: 1,
      resumed: false,
      model: DEFAULT_LEADER_MODEL,
      prompt: "",
      rawStdout: "",
      rawStderr: "",
      resultText: "",
      durationMs: 800,
      attempts: 1,
    },
  }

  // 2. evaluateRun positive case
  {
    const ev = evaluateRun(baseCut, baseEst)
    check(
      "evaluateRun passes valid 3-quest campaign",
      ev.allTargetsMet && ev.isCampaign && ev.skillReadFirst && ev.partsOk && ev.filesMaxOk
        && ev.questsLe10Files === 3 && ev.totalQuests === 3 && ev.noMissing && ev.afterAllNeeded && ev.replyTwoLines,
      JSON.stringify(ev),
    )
  }

  // 3. evaluateRun catches 7 distinct faults
  {
    const single = evaluateRun({ ...baseCut, quests: [baseCut.quests[0]!] }, baseEst)
    check("evaluateRun catches non-campaign (1 quest)", !single.isCampaign && !single.allTargetsMet)

    const noSkill = evaluateRun({ ...baseCut, skillReadFirst: false }, baseEst)
    check("evaluateRun catches skill not read first", !noSkill.skillReadFirst && !noSkill.allTargetsMet)

    const tooManyParts = evaluateRun(baseCut, {
      ...baseEst,
      quests: [baseEst.quests[0]!, { ...baseEst.quests[1]!, parts: 4 }, baseEst.quests[2]!],
    })
    check("evaluateRun catches >3 parts", !tooManyParts.partsOk && tooManyParts.maxParts === 4 && !tooManyParts.allTargetsMet)

    const tooManyFiles = evaluateRun(baseCut, {
      ...baseEst,
      quests: [
        baseEst.quests[0]!,
        { ...baseEst.quests[1]!, files: Array.from({ length: 16 }, (_, i) => `src/f${i}.ts`) },
        baseEst.quests[2]!,
      ],
    })
    check("evaluateRun catches >15 files", !tooManyFiles.filesMaxOk && tooManyFiles.maxFiles === 16 && !tooManyFiles.allTargetsMet)

    const missing = evaluateRun(baseCut, { ...baseEst, missingDemands: ["Keep undo working"] })
    check("evaluateRun catches missing demand", !missing.noMissing && missing.missingCount === 1 && !missing.allTargetsMet)

    const badAfter = evaluateRun(baseCut, {
      ...baseEst,
      quests: [
        baseEst.quests[0]!,
        { ...baseEst.quests[1]!, afterCheck: [{ afterOrder: 1, needed: false, why: "Can run side by side" }] },
        baseEst.quests[2]!,
      ],
    })
    check("evaluateRun catches unneeded after edge", !badAfter.afterAllNeeded && badAfter.unneededAfter.length === 1 && !badAfter.allTargetsMet)

    const longReply = evaluateRun({ ...baseCut, replyLines: 3 }, baseEst)
    check("evaluateRun catches non-2-line reply", !longReply.replyTwoLines && longReply.replyLines === 3 && !longReply.allTargetsMet)

    const missingEst = evaluateRun(baseCut, undefined)
    check(
      "evaluateRun rejects missing Leader estimate",
      !missingEst.allTargetsMet && !missingEst.partsOk && !missingEst.filesMaxOk
        && !missingEst.noMissing && !missingEst.afterAllNeeded && missingEst.missingCount === -1 && missingEst.duplicateCount === -1,
    )

    const zeroCallEst = evaluateRun(baseCut, { ...baseEst, rawCall: { ...baseEst.rawCall!, attempts: 0 } })
    check("evaluateRun rejects zero-attempt Leader estimate", !zeroCallEst.allTargetsMet && !zeroCallEst.partsOk && !zeroCallEst.noMissing && zeroCallEst.missingCount === -1)

    const noRawCallEst = evaluateRun(baseCut, { ...baseEst, rawCall: undefined })
    check("evaluateRun rejects Leader estimate without rawCall", !noRawCallEst.allTargetsMet && !noRawCallEst.partsOk && !noRawCallEst.noMissing)

    const emptyFilesEst = evaluateRun(baseCut, {
      ...baseEst,
      quests: [baseEst.quests[0]!, { ...baseEst.quests[1]!, files: [] }, baseEst.quests[2]!],
    })
    check(
      "evaluateRun rejects empty files estimate without counting <=10",
      !emptyFilesEst.allTargetsMet && !emptyFilesEst.filesMaxOk && !emptyFilesEst.noMissing && emptyFilesEst.questsLe10Files === 2,
    )

    const zeroPartsEst = evaluateRun(baseCut, {
      ...baseEst,
      quests: [baseEst.quests[0]!, { ...baseEst.quests[1]!, parts: 0 }, baseEst.quests[2]!],
    })
    check("evaluateRun rejects zero parts estimate", !zeroPartsEst.allTargetsMet && !zeroPartsEst.partsOk && !zeroPartsEst.noMissing)

    const missingQuestEst = evaluateRun(baseCut, { ...baseEst, quests: [baseEst.quests[0]!, baseEst.quests[2]!] })
    check(
      "evaluateRun rejects incomplete quest estimate",
      !missingQuestEst.allTargetsMet && !missingQuestEst.partsOk && !missingQuestEst.filesMaxOk && !missingQuestEst.noMissing && !missingQuestEst.afterAllNeeded,
    )

    const failedCut = evaluateRun({ ...baseCut, error: "boom" }, baseEst)
    check("evaluateRun rejects failed cut even with estimate", !failedCut.allTargetsMet && !failedCut.isCampaign && !failedCut.noMissing)

    const zeroCallCutFailures = collectMeasurementFailures([{ n: 4, run: 1, cut: baseCut, estimate: baseEst }], 1, DEFAULT_LEADER_MODEL)
    const missingEstFailures = collectMeasurementFailures([{ n: 4, run: 1, cut: { ...baseCut, calls: [{ ...baseEst.rawCall! }] }, estimate: undefined }], 1, DEFAULT_LEADER_MODEL)
    const zeroLeaderFailures = collectMeasurementFailures([{ n: 4, run: 1, cut: { ...baseCut, calls: [{ ...baseEst.rawCall! }] }, estimate: { ...baseEst, rawCall: { ...baseEst.rawCall!, attempts: 0 } } }], 1, DEFAULT_LEADER_MODEL)
    const okFailures = collectMeasurementFailures([{ n: 4, run: 1, cut: { ...baseCut, calls: [{ ...baseEst.rawCall! }] }, estimate: baseEst }], 1, DEFAULT_LEADER_MODEL)
    check(
      "collectMeasurementFailures rejects zero-call cut, missing estimate, and zero-attempt Leader",
      zeroCallCutFailures.length === 1 && missingEstFailures.length === 1 && zeroLeaderFailures.length === 1 && okFailures.length === 0,
      JSON.stringify({ zeroCallCutFailures, missingEstFailures, zeroLeaderFailures, okFailures }),
    )
  }

  // 4. formatSummaryTable formats row and escapes pipes
  {
    const ev = evaluateRun(baseCut, baseEst)
    const table = formatSummaryTable([{ n: 4, run: 1, cut: baseCut, estimate: baseEst, eval: ev, rawFile: "/tmp/out.json" }])
    check(
      "formatSummaryTable formats row and escapes pipes",
      table.includes("| Q4 | r1 | yes | Small \\| Campaign | 3 | 2 | 3 | 3/3 | 0 | 0 | yes | yes | 2.0s |"),
      table,
    )
  }

  // 5. PriorityPool respects concurrency limit and priority ordering
  {
    const pool = new PriorityPool(1)
    const order: string[] = []
    let active = 0
    let maxActive = 0
    const work = (label: string, ms: number) => async () => {
      active++
      if (active > maxActive) maxActive = active
      order.push(label)
      await Bun.sleep(ms)
      active--
    }
    const p1 = pool.run(1, work("first", 30))
    const p2 = pool.run(1, work("low", 5))
    const p3 = pool.run(2, work("high", 5))
    await Promise.all([p1, p2, p3])
    check(
      "PriorityPool enforces concurrency and runs higher priority first",
      maxActive === 1 && order.join(",") === "first,high,low",
      `maxActive=${maxActive} order=${order.join(",")}`,
    )
  }

  console.log(`\nSelf-test: ${total - failures.length}/${total} checks passed (no model).`)
  return failures.length === 0 ? 0 : 1
}

async function checkDocs(srcDir: string, docPath = join(dirname(srcDir), "docs", "cut-a-wish.md")): Promise<string[]> {
  const errors: string[] = []
  if (!existsSync(docPath)) return [`docs file not found: ${docPath}`]
  const content = readFileSync(docPath, "utf8")

  if (!/deploy\/god-cut\.ts/.test(content)) errors.push("missing tool reference deploy/god-cut.ts")
  if (!/\*\*God model:\*\*\s*`?\S+\/\S+`?/i.test(content)) errors.push("missing God model metadata")
  if (!/\*\*Leader estimate model[^:]*:\*\*\s*`?\S+\/\S+`?/i.test(content)) errors.push("missing Leader estimate model metadata")
  if (!/(?:~\/|\/)\S*ichor-notes\//.test(content)) errors.push("missing raw answers path outside repository")
  if (!/First \(10 runs/.test(content) || !/Final \(20 runs/.test(content)) errors.push("missing First vs Final target summary columns")

  const summaryHead = /^###\s+Per-wish summary\b.*$/m.exec(content)
  const cutsHead = /^##\s+The ten real wishes and their cuts\b.*$/m.exec(content)
  if (!summaryHead) errors.push('missing section "### Per-wish summary"')
  if (!cutsHead) errors.push('missing section "## The ten real wishes and their cuts"')

  if (summaryHead && cutsHead && summaryHead.index < cutsHead.index) {
    const summarySection = content.slice(summaryHead.index, cutsHead.index)
    const afterCuts = content.slice(cutsHead.index + cutsHead[0].length)
    const nextH2 = /^##\s+/m.exec(afterCuts)
    const cutsSection = nextH2 ? afterCuts.slice(0, nextH2.index) : afterCuts

    for (const n of TEN_WISHES) {
      const rowRe = new RegExp(`^\\|\\s*Q${n}\\s*\\|(.+)\\|$`, "m")
      const sumRow = rowRe.exec(summarySection)
      if (!sumRow || sumRow[1]!.split("|").length < 3) {
        errors.push(`Per-wish summary missing row for Q${n}`)
      }
      const cutRow = rowRe.exec(cutsSection)
      if (!cutRow) {
        errors.push(`Ten-wish cuts table missing row for Q${n}`)
      } else {
        const cells = cutRow[1]!.split("|").map(s => s.trim())
        const cutCol = cells.slice(2).join("|")
        if (!cutCol.includes("#1") || !cutCol.includes("#2") || !cutCol.includes("after") || !/\b\d+p,\s*\d+f\)/.test(cutCol)) {
          errors.push(`Ten-wish cuts row for Q${n} is missing multi-quest parts/files/after details`)
        }
      }
    }
  }

  const cutMod = await import(join(srcDir, "cut.ts")) as typeof import("../src/cut.ts")
  const prompts = await import(join(srcDir, "prompts.ts")) as typeof import("../src/prompts.ts")
  if (cutMod.CUT_PATH !== "skills/cut-a-wish/SKILL.md") errors.push(`unexpected CUT_PATH: ${cutMod.CUT_PATH}`)
  if (!cutMod.CUT_SKILL.length || cutMod.CUT_SKILL.length > cutMod.CUT_LIMIT) {
    errors.push(`CUT_SKILL length ${cutMod.CUT_SKILL.length} out of range 1..${cutMod.CUT_LIMIT}`)
  }
  if (prompts.GOD.length > prompts.GOD_LIMIT) {
    errors.push(`prompts.GOD length ${prompts.GOD.length} exceeds ${prompts.GOD_LIMIT}`)
  }
  if (!prompts.CUT_FORM.includes('"campaign"') || !prompts.CUT_FORM.includes('"after"')) {
    errors.push("prompts.CUT_FORM missing campaign/after instructions")
  }
  if (!prompts.ABILITIES.cut.includes(cutMod.CUT_PATH)) {
    errors.push(`prompts.ABILITIES.cut does not reference ${cutMod.CUT_PATH}`)
  }

  return errors
}

async function runOfflineChecks(srcDir: string, mode: { selfTest: boolean; checkDocs: boolean }): Promise<number> {
  ensureDeps()
  let code = 0
  if (mode.selfTest) {
    const rc = await runSelfTest()
    if (rc !== 0) code = rc
  }
  if (mode.checkDocs) {
    const errors = await checkDocs(srcDir)
    if (errors.length) {
      for (const e of errors) console.error(`FAIL --check-docs: ${e}`)
      code = 1
    } else {
      console.log(`PASS --check-docs: docs/cut-a-wish.md matches all ${TEN_WISHES.length} wishes and live cut-a-wish limits.`)
    }
  }
  return code
}

// --- Entrypoint ---

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    process.exit(0)
  }

  const srcDir = resolveSrcDir(opts.src)

  // Worker mode (isolated throwaway HOME).
  if (opts.workerWishFile && opts.workerN !== undefined && opts.workerRun !== undefined) {
    const wish = JSON.parse(readFileSync(opts.workerWishFile, "utf8")) as WishInput
    const res = await runCutWorker(srcDir, opts.model ?? DEFAULT_MODEL, opts.leaderModel ?? DEFAULT_LEADER_MODEL, wish, opts.workerRun)
    writeFileSync(process.env.ICHOR_CUT_RESULT!, JSON.stringify(res))
    process.exit(0)
  }

  if (opts.selfTest || opts.checkDocs) {
    process.exit(await runOfflineChecks(srcDir, { selfTest: opts.selfTest, checkDocs: opts.checkDocs }))
  }

  if (!opts.wishes) {
    console.error("Missing required --wishes FILE. Run with --help for usage.")
    process.exit(1)
  }
  ensureDeps()

  const realHome = process.env.HOME ?? "/tmp"
  const wishesPath = resolve(opts.wishes)
  if (!existsSync(wishesPath)) {
    console.error(`Cannot run measurement: wishes file not found: ${wishesPath}`)
    process.exit(1)
  }
  const allWishes = JSON.parse(readFileSync(wishesPath, "utf8")) as WishInput[]
  const onlySet = opts.only
    ? new Set(opts.only.split(",").map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0))
    : undefined
  const selected = onlySet ? allWishes.filter(w => onlySet.has(w.n)) : allWishes
  if (!selected.length) throw new Error(`No wishes matched${opts.only ? ` --only ${opts.only}` : ""} in ${wishesPath}`)

  const [godInfo, leaderInfo] = await Promise.all([
    resolveModel(opts.model, realHome, "god", DEFAULT_MODEL),
    resolveModel(opts.leaderModel, realHome, "leader", DEFAULT_LEADER_MODEL),
  ])
  for (const [role, info] of [["God", godInfo], ["Leader", leaderInfo]] as const) {
    console.log(`${role}: ${info.model} (${info.source})`)
    if (info.source.startsWith("default")) {
      console.error(`Cannot confirm the configured ${role}. Supply the model explicitly or restore API access.`)
      process.exit(2)
    }
    try {
      if (role === "God") requireClaude(info.model)
      else requireLeaderModel(info.model)
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e))
      process.exit(2)
    }
  }
  const rev = gitRev(dirname(srcDir))
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)
  const rawDir = resolve(opts.rawDir ?? join(realHome, ".cache", "ichor-notes", `cut-${stamp}-${rev}`))
  if (rawDir === REPO_ROOT || rawDir.startsWith(`${REPO_ROOT}/`)) {
    throw new Error(`Raw answers folder must be outside the repository: ${rawDir}`)
  }
  mkdirSync(rawDir, { recursive: true })

  console.log(`Source:       ${srcDir} (commit ${rev})`)
  console.log(`Raw answers:  ${rawDir}`)
  console.log(`Running ${selected.length} wishes x ${opts.runs} run(s) (concurrency ${opts.concurrency})...\n`)

  const pool = new PriorityPool(Math.max(1, opts.concurrency))
  const repoForEstimate = dirname(srcDir)
  const jobs: { wish: WishInput; run: number }[] = []
  for (let run = 1; run <= opts.runs; run++) {
    for (const wish of selected) jobs.push({ wish, run })
  }

  let fatalUnreachable: string | undefined
  const records: WishRunRecord[] = []

  await Promise.all(jobs.map(async job => {
    if (fatalUnreachable) return
    const cut = await pool.run(1, () =>
      spawnCutWorker(srcDir, godInfo.model, leaderInfo.model, job.wish, job.run, realHome),
    )
    if (cut.error?.startsWith("MODEL_UNREACHABLE:")) {
      fatalUnreachable = cut.error
      return
    }
    const qDesc = cut.quests.map((q, i) => `#${q.campaign?.order ?? i + 1}${q.after?.length ? `(after ${q.after.join(",")})` : ""}`).join(" ")
    console.log(`[CUT] Q${String(job.wish.n).padStart(2)} r${job.run} (${(cut.durationMs / 1000).toFixed(1)}s) skill1st=${cut.skillReadFirst ? "Y" : "N"} quests=${cut.quests.length} replyLines=${cut.replyLines} ${cut.error ? `ERR: ${cut.error}` : qDesc}`)

    let estimate: LeaderEstimate | undefined
    if (!cut.error && cut.calls.length > 0 && cut.quests.length > 0 && !fatalUnreachable) {
      // Priority 2 so estimates start immediately once a wish's cut finishes.
      estimate = await pool.run(2, () =>
        runLeaderEstimate(job.wish, cut, leaderInfo.model, realHome, repoForEstimate),
      )
      if (estimate.error?.startsWith("MODEL_UNREACHABLE:")) {
        fatalUnreachable = estimate.error
        return
      }
    }

    const evaluation = evaluateRun(cut, estimate)
    const rawFile = join(rawDir, `q${String(job.wish.n).padStart(2, "0")}-r${job.run}.json`)
    writeFileSync(rawFile, JSON.stringify({
      n: job.wish.n,
      run: job.run,
      godModel: godInfo.model,
      leaderModel: leaderInfo.model,
      cut,
      estimate,
      eval: evaluation,
    }, null, 2))

    const rec: WishRunRecord = { n: job.wish.n, run: job.run, cut, estimate, eval: evaluation, rawFile }
    records.push(rec)

    const estSec = ((estimate?.durationMs ?? 0) / 1000).toFixed(1)
    console.log(
      `[EST] Q${String(job.wish.n).padStart(2)} r${job.run} (${estSec}s) maxParts=${evaluation.maxParts} maxFiles=${evaluation.maxFiles} <=10=${evaluation.questsLe10Files}/${evaluation.totalQuests} missing=${evaluation.missingCount} dup=${evaluation.duplicateCount} afterOK=${evaluation.afterAllNeeded ? "Y" : "N"} allOK=${evaluation.allTargetsMet ? "PASS" : "MISS"}${estimate?.error ? ` ERR: ${estimate.error}` : ""}`,
    )
  }))

  if (fatalUnreachable) {
    console.error(`\nModel is not reachable (${fatalUnreachable}). Stopped without substituting another model.`)
    process.exit(2)
  }

  records.sort((a, b) => a.n - b.n || a.run - b.run)

  console.log("\n--- Cut measurement table ---\n")
  console.log(formatSummaryTable(records))
  printTotals(records)

  const failedReasons = collectMeasurementFailures(records, jobs.length, leaderInfo.model)

  // Save compact summary without wish text or full prompts/stdout to summary.json in rawDir.
  const summary = {
    srcDir,
    rev,
    godModel: godInfo.model,
    leaderModel: leaderInfo.model,
    runs: opts.runs,
    rawDir,
    ...(failedReasons.length ? { error: failedReasons.join("; ") } : {}),
    records: records.map(r => ({
      n: r.n,
      run: r.run,
      rawFile: r.rawFile,
      durationMs: r.cut.durationMs,
      estimateDurationMs: r.estimate?.durationMs ?? 0,
      cutCalls: r.cut.calls.length,
      estimateAttempts: r.estimate?.rawCall?.attempts ?? 0,
      ...(r.estimate?.model ? { estimateModel: r.estimate.model } : {}),
      ...(r.cut.error ? { cut: { error: r.cut.error } } : {}),
      ...(r.estimate?.error ? { estimate: { error: r.estimate.error } } : {}),
      skillRead: r.cut.skillRead,
      skillReadFirst: r.cut.skillReadFirst,
      campaignName: r.cut.campaignName,
      replyLines: r.cut.replyLines,
      replyText: r.cut.replyText,
      quests: r.cut.quests.map((q, idx) => {
        const order = q.campaign?.order ?? idx + 1
        const est = r.estimate?.quests.find(e => e.order === order)
        return {
          order,
          n: q.n,
          title: q.title,
          after: q.after ?? [],
          parts: est?.parts ?? 0,
          filesCount: est?.files.length ?? 0,
          files: est?.files ?? [],
          afterCheck: est?.afterCheck ?? [],
        }
      }),
      missingDemands: r.estimate?.missingDemands ?? [],
      duplicateDemands: r.estimate?.duplicateDemands ?? [],
      eval: r.eval,
    })),
  }
  const summaryPath = opts.jsonOut ? resolve(opts.jsonOut) : join(rawDir, "summary.json")
  if (summaryPath === REPO_ROOT || summaryPath.startsWith(`${REPO_ROOT}/`)) {
    throw new Error(`Summary output must be outside the repository: ${summaryPath}`)
  }
  writeFileSync(summaryPath, JSON.stringify(summary, null, 2))
  console.log(`\nSummary saved: ${summaryPath}`)
  if (failedReasons.length) {
    console.error("\nMeasurement incomplete or failed (not accepted as successful):")
    for (const reason of failedReasons) console.error(`- ${reason}`)
    process.exit(1)
  }
}

if (import.meta.main) {
  await main()
}
