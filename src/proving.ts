/** Runs task and quest proofs on an own server in a fresh checkout, hides secrets, and keeps the real output. */
import { createHash } from "node:crypto"
import { cleanBuild } from "./compile-failure.ts"
import { usesWarmDotnet, warmDotnetAcquire, warmDotnetCheckout } from "./bryta-build-cache.ts"
import { workerMilliseconds } from "./worker-clock.ts"
import type { NativeDispatch } from "./build-receipt.ts"
import { buildReceiptMatches, followBuildReceipt, readBuildReceipt, sameWorker, type BuildAttempt } from "./build-receipt.ts"
import { afterKey, afterOwner, afterTree, afterWorker, publishAfter, readAfter, type AfterAttempt } from "./after-attempt.ts"
import { agentWorkshop } from "./agent-workshop.ts"
import { agentFailure, agentFinish, agentProof, agentSetup, agentWait, providerWait } from "./agent-proof.ts"
import { sameGitObjectFormat } from "./git-object-format.ts"
import { keep, read } from "./media.ts"
import { journeyTools, usesJourney } from "./journey-tools.ts"
import { checksAll, parseTrialFilter, proveKey, readScenarioName, resolveBeforeFiles, type TrialCandidate } from "./proof-comparison.ts"
import {
  canReuseCachedRun,
  classifyBeforeOutputFailure,
  cloneProofRun,
  failedLines,
  formatProofsList,
  formatProofText,
  verdict,
} from "./proof-evidence.ts"
import { proofCommandLimit, tooLongCommand } from "./proof-command.ts"
import { proofCachePrefix, proofShell } from "./proof-shell.ts"
import { orderProofs } from "./proof-order.ts"
import { worker } from "./server-role.ts"
import { hide } from "./secret.ts"
import { pressured, PRESSURE_WAIT } from "./proof-pressure.ts"
import { AGENT_GB, memoryHeadroom } from "./agent-memory.ts"
import { COMPILER_GB, compilerFits } from "./compiler-capacity.ts"
import { buildBudget, buildScope, busyProof, plannedBuild, startupLock, type Build, type ComparisonBuild } from "./proof-build.ts"
import { rentOf } from "./rent-money.ts"
import { measured, usable } from "./startup-memory.ts"
import { compilerHeadroom, run, takes } from "./servers.ts"
import { ProofQueue } from "./proof-queue.ts"
import { elsewhere, queued, shopServers, shopWait, takeAgain, takeShop, type Shop } from "./shop.ts"
import { WAIT_SHOP } from "./status.ts"
import { all, get } from "./store.ts"
import { repoTarget, type WorkspaceRepo } from "./repos.ts"
import type { Project, Proof, ProofFile, ProofRun, Prove, Quest, Server, Task, WaitCause } from "./types.ts"

export { checksAll, collectQuestProofs, mergeProve, mergeQuestProofs, OLD_MAIN, planProveAll, proveKey, startFirst, type QuestProofPlan } from "./proof-comparison.ts"
export { classifyBeforeOutputFailure, failedLines, hasBeforeProvenance, inconclusiveBeforeReason, isInconclusiveRun, verdict } from "./proof-evidence.ts"

/** Commands of one job that run side by side: three, and more on a server with very many cores. On a rented machine bounded by both cores and memory (2.5 GB/slot) to avoid OOM kills. */
export const perServer = (id: string) => {
  if (typeof timing.slots === "number" && Number.isFinite(timing.slots) && timing.slots >= 1) return Math.floor(timing.slots)
  const s = get("server", id), cores = s?.load?.cores ?? 0
  if (s?.rented) {
    const memCap = Math.max(2, Math.floor((s.load?.totalGb || 8) / 2.5))
    return cores > 0 ? Math.max(1, Math.min(cores, memCap)) : memCap
  }
  return Math.max(3, Math.floor(cores / 12))
}
const OUT_MAX = 8_000
/** A command that ran longer than this is tried again side by side with others. */
const SLOW_MS = 45_000
const SERVER_CAP = 102_400

/** Timing defaults; tests may set `seconds` to shorten the command time limit. */
export const timing = {
  /** Overrides `Prove.minutes` when set (in seconds). */
  seconds: undefined as number | undefined,
  /** Seconds per minute for `Prove.minutes`. */
  minuteSeconds: 60,
  /** Leftover checkouts older than this many hours are removed at the next run. */
  pruneHours: 2,
  /** How often it looks whether a workshop is free, and for how long. */
  shopMs: 500, shopWaitMs: 20 * 60_000,
  /** Test-only override for commands allowed side by side on one server. */
  slots: undefined as number | undefined,
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

function clampMinutes(minutes?: number): number {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return 5
  return Math.min(30, minutes)
}

function limitSeconds(what: Prove): number {
  if (timing.seconds !== undefined) return Math.max(1, Math.round(timing.seconds))
  return Math.max(1, Math.round(clampMinutes(what.minutes) * timing.minuteSeconds))
}

/** Validates a relative file path for `before` runs: no leading `/`, no `..`, no options, no control chars. */
function checkFilePath(raw: string): { ok: true; path: string } | { ok: false; why: string } {
  if (!raw || /[\0\r\n\\]/.test(raw)) return { ok: false, why: `Invalid test file path: ${raw.slice(0, 120)}` }
  if (raw.startsWith("/") || raw.startsWith("-") || raw.startsWith(":(")) {
    return { ok: false, why: `Invalid test file path: ${raw}` }
  }
  const parts = raw.split("/")
  if (parts.some(seg => seg === "..")) return { ok: false, why: `Invalid test file path: ${raw}` }
  const cleaned = parts.filter(seg => seg !== "" && seg !== ".").join("/")
  if (!cleaned || cleaned === "." || cleaned.startsWith("-")) {
    return { ok: false, why: `Invalid test file path: ${raw}` }
  }
  return { ok: true, path: cleaned }
}

function validRef(ref: string | undefined): ref is string {
  return !!ref && !ref.startsWith("-") && !/[\s\0]/.test(ref)
}

function repoId(projectId: string): string {
  return projectId.replace(/[^A-Za-z0-9._-]/g, "_") || "project"
}

const GIT_AUTH = /permission denied|authentication failed|could not read username|repository not found/i

// The commands running side by side on a server, bounded by perServer(id).
type CompilerHold = { started: number; freeGb: number; totalGb: number; build: Build; cpus: number; candidate?: string }
type BuildAdmission = CompilerHold | "pressure" | "stale"
type BuildGuard = {
  revisedProofs?: readonly Proof[]
  current: () => boolean
  dispatch?: NativeDispatch
  alternate?: () => boolean
  staleAlternate?: () => boolean
  resume?: boolean
  attempt?: BuildAttempt
  earlier?: { on: Server; started: number }[]
  follow?: (server: string) => void
  failed?: (run: ProofRun) => Promise<boolean>
  sourceFailure?: { quest: string; record: (run: ProofRun, log: string) => void; previous: () => ProofRun | undefined; certain: (run: ProofRun) => boolean }
}
type QueueWait = BuildGuard & { lowSince?: number }
type ServerSlot = { active: number; compiling: Set<CompilerHold>; queue: ProofQueue<BuildAdmission> }
const serverSlots = new Map<string, ServerSlot>()

/** Rented machines with <= 12 GB (or unmeasured memory) serialize independent TypeScript compiler runs to avoid OOM kills. */
function isSmallRented(s: Server | undefined): boolean {
  if (!s?.rented) return false
  const totalGb = s.load?.totalGb ?? 0
  return totalGb <= 0 || totalGb <= 12
}

/** A shared build uses one compiler, even when it also checks HEAD.
 * Placement only estimates room. Admission rechecks it at execution. */
export function buildSlots(s: Server) {
  const headroom = compilerHeadroom(s)
  if (!s.load || headroom === undefined) return 0
  const cores = isSmallRented(s) ? 1 : buildBudget(s.load, !!s.rented).concurrent
  const active = serverSlots.get(s.id)?.compiling.size ?? 0
  return Math.max(0, Math.min(cores, perServer(s.id), Math.floor(headroom / COMPILER_GB)) - active)
}

/** Whether a rented machine can run one command more than its base slots, without oversubscribing past cores or running short of memory. */
export function roomForMore(s: Server | undefined, active: number): boolean {
  const l = s?.load
  return !!s?.rented && !!l?.online && !pressured(l) && active < l.cores && l.load1 < l.cores * 0.75 && l.freeGb > 2.5 && memoryHeadroom(l) > 0
}
/** One more every two seconds, so that the next look already sees what the last one costs. */
let looking: ReturnType<typeof setInterval> | undefined
function lookForRoom() {
  looking ??= setInterval(() => {
    for (const [id, slot] of serverSlots) {
      if (!slot.queue.length) continue
      slot.queue.dropStale()
      syncQueue(id, slot)
      if (!slot.queue.length) continue
      const s = get("server", id)
      if (slot.active < perServer(id)) drainServerSlot(id, slot)
      else if (!(slot.compiling.size > 0 && isSmallRented(s)) && roomForMore(s, slot.active)) startQueued(id, slot)
    }
  }, 2_000)
}

/** No await between reading the worker, charging it and waking the caller. */
function reserveCompiler(id: string, slot: ServerSlot, build: Build, candidate?: string, wait?: QueueWait): BuildAdmission | undefined {
  const server = get("server", id)
  // A fresh pressure report can arrive after placement or while queued.
  // Give the workshop back so another eligible worker can take the check.
  if (wait && !wait.current()) return "stale"
  if (pressured(server?.load)) return "pressure"
  if (wait && slot.compiling.size) wait.lowSince = undefined
  if (!server?.load || (slot.compiling.size > 0 && isSmallRented(server))) return
  const headroom = compilerHeadroom(server)
  if (headroom === undefined) return
  const started = Date.now(), { load } = server
  const active = Array.from(slot.compiling)
  if (build === "bryta-startup" && active.some(h => h.build === build)) return
  if (candidate && active.some(h => h.candidate === candidate)) return
  const independent = build === "independent" && active.every(h => h.build === "independent")
  const budget = buildBudget(load, !!server.rented, independent)
  if (active.length >= budget.concurrent) return
  const settled = active.filter(h => h.totalGb === load.totalGb && measured(id, load, h.started, started))
  if (!compilerFits(headroom, load.freeGb, slot.compiling.size, settled.map(h => h.freeGb))) {
    // The checkout is prepared but this command has never run. Wait
    // through teardown and fresh measurements before returning the job.
    if (wait?.alternate && !active.length && server.rented) {
      wait.lowSince ??= started
      if (measured(id, load, wait.lowSince, started) && wait.alternate()) {
        console.info("Worker proof memory", id, "queued build returned after", Math.round((started - wait.lowSince) / 1000),
          "s,", headroom.toFixed(1), "GiB available above reserve")
        return "pressure"
      }
    }
    return
  }
  const hold = { started, freeGb: load.freeGb, totalGb: load.totalGb, build, cpus: budget.cpus, candidate }
  slot.compiling.add(hold)
  return hold
}

function syncQueue(id: string, slot: ServerSlot) {
  if (slot.queue.length) queued.set(id, slot.queue.length)
  else {
    queued.delete(id)
    if (!slot.active) serverSlots.delete(id)
    if (!queued.size && looking) { clearInterval(looking); looking = undefined }
  }
}

function startQueued(id: string, slot: ServerSlot) {
  const next = slot.queue.shift(slot.compiling.size > 0)
  if (!next) return false
  slot.active++
  syncQueue(id, slot)
  next.start(next.hold)
  return true
}

function drainServerSlot(id: string, slot: ServerSlot) {
  while (slot.queue.length && slot.active < perServer(id)) {
    if (!startQueued(id, slot)) break
  }
  syncQueue(id, slot)
}

/** A missing heartbeat cannot admit a compiler. Even behind an occupied
 * slot a fresh submission may return an unstarted command to the scheduler.
 * Never detach from an active compiler for this candidate. */
function queuedBuild(id: string, slot: ServerSlot, candidate: string, guard: BuildGuard): QueueWait {
  if (!guard.staleAlternate) return { ...guard }
  return { ...guard, current: () => {
    if (!guard.current()) return false
    const load = get("server", id)?.load
    if (load && usable(load, Date.now())) return true
    if ([...slot.compiling].some(c => c.candidate === candidate) || !guard.staleAlternate?.()) return true
    console.info("Worker proof telemetry", id, "unstarted build returned", load ? Date.now() - load.at : "unknown", "ms since report")
    return false
  } }
}

async function withServerSlot(id: string, fn: (hold?: CompilerHold) => Promise<RunResult>, free: boolean, build?: Build, candidate?: string, guard?: BuildGuard): Promise<RunResult> {
  if (free && !build) return await fn()
  const slot: ServerSlot = serverSlots.get(id) ?? { active: 0, compiling: new Set(), queue: new ProofQueue<BuildAdmission>() }
  serverSlots.set(id, slot)
  let hold: BuildAdmission | undefined
  const wait = guard && candidate ? queuedBuild(id, slot, candidate, guard) : undefined
  const reserve = build && (() => reserveCompiler(id, slot, build, candidate, wait))
  if (!slot.queue.length && slot.active < perServer(id) && (!reserve || (hold = reserve()))) {
    slot.active++
  } else {
    const admitted = await new Promise<boolean>(resolve => {
      let timeout: ReturnType<typeof setTimeout> | undefined
      const finish = (admitted: boolean, reservation?: BuildAdmission) => {
        if (timeout) clearTimeout(timeout)
        hold = reservation
        resolve(admitted)
      }
      const cancel = slot.queue.push(reservation => finish(true, reservation), reserve,
        wait && { current: wait.current, cancel: () => finish(false) })
      if (reserve) timeout = setTimeout(() => {
        if (!cancel()) return
        drainServerSlot(id, slot)
        finish(false)
      }, timing.shopWaitMs)
      drainServerSlot(id, slot)
      if (slot.queue.length) lookForRoom()
    })
    if (!admitted) return { wait: WAIT_SHOP, cause: "room" }
  }
  try {
    if (hold === "stale" || (wait && !wait.current())) return { wait: WAIT_SHOP, cause: "room" }
    if (hold === "pressure") return { wait: PRESSURE_WAIT, cause: "room" }
    return await fn(hold)
  } finally {
    slot.active--
    if (typeof hold === "object") slot.compiling.delete(hold)
    drainServerSlot(id, slot)
  }
}

type RunSpec = {
  guard?: BuildGuard
  role: "now" | "before"
  key: string
  checkout: string
  requested: string
  tree: string
  newCommit: string
  files: string[]
  fileManifest: ProofFile[]
  cmd: string
  limitSec: number
  expectedExit?: number
  afterAttempt?: AfterAttempt
  bounded?: boolean
  coverage?: string
  comparisonBuild?: ComparisonBuild
  comparisonMain?: string
}

// History-sensitive checks can change even when two commits share a tree.
const comparisonKey = (p: Project, checkout: string, main?: string, repo?: string | WorkspaceRepo) => {
  const t = repoTarget(p, repo)
  return main ? [t.branch, main, checkout, ...(t.repo.primary ? [] : [t.id])] : []
}

function executionKey(inputs: unknown[], command: string, seconds: number, history: string[]) {
  const program = proofShell(command)
  return proofCachePrefix(program) + sha256(JSON.stringify([...inputs, program, seconds, ...history]))
}

/** Looks up a reusable finished `ProofRun` with the same key and valid provenance already stored on a task or quest of this project. */
function findCachedRun(
  projectId: string,
  resumed: readonly Pick<Quest, "id" | "proofs">[] | undefined,
  spec: RunSpec,
): { run: ProofRun; from: string } | undefined {
  const usable = (r: ProofRun | undefined): r is ProofRun =>
    !!r && r.key === spec.key && (spec.role === "before" || r.code === (spec.expectedExit ?? 0)) && canReuseCachedRun(r, {
      role: spec.role,
      tree: spec.tree,
      files: spec.fileManifest,
      expectedExit: spec.expectedExit,
    })
  const quests = all("quest").filter(q => q.project === projectId)
  for (const q of quests) {
    for (const pr of q.proofs ?? []) {
      if (usable(pr.now)) return { run: pr.now, from: `quest:${q.id}:${pr.id}` }
      if (usable(pr.before)) return { run: pr.before, from: `quest:${q.id}:${pr.id}` }
    }
  }
  const questIds = new Set(quests.map(q => q.id))
  // The progress callback replaces the store's proofs with "runs" before
  // lookup. Check its pre-update snapshot with the same provenance rules.
  for (const q of resumed ?? []) if (questIds.has(q.id)) {
    for (const pr of q.proofs ?? []) {
      const run = spec.role === "before" ? pr.before : pr.now
      if ((pr.state === "ok" || pr.state === "runs") && usable(run) &&
          run.commit === spec.checkout && run.comparisonMain === spec.comparisonMain &&
          (spec.role !== "before" || run.from === spec.newCommit))
        return { run, from: `quest:${q.id}:${pr.id}` }
    }
  }
  for (const t of all("task")) {
    if (!questIds.has(t.quest)) continue
    for (const pr of t.proofs ?? []) {
      if (usable(pr.now)) return { run: pr.now, from: `task:${t.id}:${pr.id}` }
      if (usable(pr.before)) return { run: pr.before, from: `task:${t.id}:${pr.id}` }
    }
  }
}

type ProofWait = { missingCandidate?: boolean; wait: string; cause?: WaitCause; owner?: boolean; executionTimeout?: boolean; reason?: string }
type RunResult = { run: ProofRun; failure?: string } | ProofWait | { bad: string }
const inflight = new Map<string, Promise<RunResult>>()

// --- Output sanitization, secret hiding and middle cut ---

const END_PRIVATE_KEY = /^[^\n]*-----END [A-Z ]{0,40}PRIVATE KEY(?: [A-Z ]{0,20})?-----*[^\n]*(?:\n|$)/m
const BEGIN_PRIVATE_KEY = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: [A-Z ]{0,20})?-*/

function cleanText(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b(?:[()#%*+][0-9A-Za-z]|[@-Z\\-_])/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
}

/** Drops everything up to an END private key line when an END line appears before any BEGIN line. */
function dropLeadingKeyTail(text: string): string {
  let out = text
  for (;;) {
    const end = END_PRIVATE_KEY.exec(out)
    if (!end) return out
    const begin = BEGIN_PRIVATE_KEY.exec(out)
    if (begin && begin.index < end.index) return out
    out = out.slice(end.index + end[0].length)
  }
}

function trimHeadLine(s: string, budget: number): string {
  if (s.length <= budget) return s.endsWith("\n") ? s.slice(0, -1) : s
  let h = s.slice(0, budget)
  if (s[budget] !== "\n") {
    const nl = h.lastIndexOf("\n")
    if (nl > 0) h = h.slice(0, nl)
  }
  return h.endsWith("\n") ? h.slice(0, -1) : h
}

function trimTailLine(s: string, budget: number): string {
  if (s.length <= budget) return s.startsWith("\n") ? s.slice(1) : s
  let t = s.slice(-budget)
  if (s[s.length - budget - 1] !== "\n") {
    const nl = t.indexOf("\n")
    if (nl >= 0 && nl < t.length - 1) t = t.slice(nl + 1)
  }
  return t.startsWith("\n") ? t.slice(1) : t
}

/** Cuts the middle of already-hidden output to at most `max` characters at line ends. */
function cutMiddle(head: string, tail: string | undefined, extraOmitted = 0, max = OUT_MAX): string {
  if (tail === undefined && extraOmitted === 0 && head.length <= max) return head
  const headSrc = head
  const tailSrc = tail ?? head
  const sepMax = 48
  const budget = Math.max(0, max - sepMax)
  const headBudget = Math.floor(budget / 2)
  const tailBudget = budget - headBudget
  let h = trimHeadLine(headSrc, headBudget)
  let t = trimTailLine(tailSrc, tailBudget)
  const omitted = tail === undefined
    ? Math.max(0, head.length - h.length - t.length) + extraOmitted
    : Math.max(0, head.length - h.length) + Math.max(0, tail.length - t.length) + extraOmitted
  const marker = `... (${omitted} characters left out) ...`
  const join = () => [h, marker, t].filter(Boolean).join("\n")
  let res = join()
  if (res.length > max) {
    const over = res.length - max
    if (h.length >= over) h = h.slice(0, h.length - over)
    else t = t.slice(Math.min(t.length, over))
    res = join()
  }
  return res.slice(0, max)
}

function sanitizeOutput(raw: { all?: string; head?: string; tail?: string; omittedBytes?: number }): string {
  if (raw.all !== undefined) {
    const cleaned = dropLeadingKeyTail(cleanText(raw.all))
    const hidden = hide(cleaned)
    return cutMiddle(hidden, undefined, 0, OUT_MAX)
  }
  const head = hide(cleanText(raw.head ?? ""))
  const tail = hide(dropLeadingKeyTail(cleanText(raw.tail ?? "")))
  return cutMiddle(head, tail, raw.omittedBytes ?? 0, OUT_MAX)
}

function lastNonEmptyLine(text: string): string {
  const lines = text.split("\n")
  for (let i = lines.length - 1; i >= 0; i--) {
    const s = lines[i]!.trim()
    if (s) return s.length <= 200 ? s : `${s.slice(0, 199)}…`
  }
  return ""
}

// --- Remote server scripts ---

const GIT_ENV = `export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=gc.auto GIT_CONFIG_VALUE_0=0 GIT_CONFIG_KEY_1=maintenance.auto GIT_CONFIG_VALUE_1=false GIT_CONFIG_KEY_2=commit.gpgsign GIT_CONFIG_VALUE_2=false`

/** Ensures the bare clone exists, fetches needed commits under flock, prunes old checkouts, and resolves trees/files. */
const PREP_SCRIPT = `set -e
${GIT_ENV}
root="$HOME/ichor/proofs"
mkdir -p "$root"
d="$root/\${ID:?}.git"
prune_min="\${PRUNE_MIN:-120}"
find "$root" -maxdepth 1 -mindepth 1 -type d \\( -name 'wt-*' -o -name 'tmp-*' \\) -mmin +"$prune_min" -exec rm -rf -- {} + 2>/dev/null || true
(
  exec 9>"$d.lock"
  flock -w 200 9
  if [ ! -f "$d/HEAD" ]; then
    rm -rf -- "$d"
    git clone --bare -q "$URL" "$d"
  fi
  [ "$(git -C "$d" config remote.origin.url)" = "$URL" ] || git -C "$d" remote set-url origin "$URL"
  git -C "$d" worktree prune --expire "\${prune_min}.minutes.ago" 2>/dev/null || true
  fetch_ref() {
    local c="$1"
    [ -z "$c" ] && return 0
    if ! git -C "$d" cat-file -e "\${c}^{commit}" 2>/dev/null; then
      git -C "$d" fetch -q origin "$c" 2>/dev/null || git -C "$d" fetch -q origin '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*'
    fi
  }
  fetch_ref "$COMMIT"
  for b in \${BASES:-}; do fetch_ref "$b"; done
)
if ! cs=$(git -C "$d" rev-parse --verify "\${COMMIT}^{commit}"); then
  [ -z "\${VERIFY_CANDIDATE:-}" ] || echo @missing-candidate
  exit 1
fi
ct=$(git -C "$d" rev-parse --verify "\${COMMIT}^{tree}")
printf '@commit-sha %s\\n@commit-tree %s\\n' "$cs" "$ct"
for b in \${BASES:-}; do
  bs=$(git -C "$d" rev-parse --verify "\${b}^{commit}")
  bt=$(git -C "$d" rev-parse --verify "\${b}^{tree}")
  printf '@base-sha %s %s\\n@base-tree %s %s\\n' "$b" "$bs" "$b" "$bt"
done
if [ -n "\${CHECK_FILES:-}" ]; then
  while IFS= read -r f; do
    [ -z "$f" ] && continue
    if obj=$(git -C "$d" rev-parse --verify "\${COMMIT}:\${f}" 2>/dev/null); then
      printf '@file %s %s\\n' "$obj" "$f"
    else
      printf '@missing %s\\n' "$f"
    fi
  done <<< "$CHECK_FILES"
fi
if [ -n "\${TRIAL_SCAN:-}" ]; then
  if git -C "$d" cat-file -e "\${ct}:deploy/trials" 2>/dev/null || git -C "$d" cat-file -e "\${ct}:deploy/trial.ts" 2>/dev/null; then
    while IFS=$'\\t' read -r meta path; do
      [ -n "$path" ] || continue
      read -r _mode kind obj <<< "$meta"
      [ "$kind" = "blob" ] || continue
      printf '@trial-file %s %s\\n' "$obj" "$path"
    done < <(git -C "$d" -c core.quotepath=false ls-tree -r --full-tree "$ct" deploy 2>/dev/null || true)
    trial_q=()
    dq='"'
    # A busy worker may be unable to start a thread per CPU. Only exit 1 means no matches.
    trial_hits=$(git -C "$d" -c core.quotepath=false grep --threads=1 -E '^[[:space:]]*await scenario\\("[^"]+"' "$ct" -- deploy/trial.ts 'deploy/trials/*.ts') || [ "$?" -eq 1 ]
    while IFS= read -r hit; do
      [ -z "$hit" ] && continue
      rest="\${hit#\${ct}:}"
      path="\${rest%%:*}"
      line="\${rest#*:}"
      printf '@trial-line %s\\t%s\\n' "$path" "$line"
      if [ -n "\${TRIAL_FILTERS:-}" ] && [ "$path" != "deploy/trial.ts" ]; then
        after="\${line#*await scenario($dq}"
        if [ "$after" != "$line" ]; then
          sname="\${after%%$dq*}"
          while IFS= read -r flt; do
            [ -n "$flt" ] || continue
            if [[ "$sname" == *"$flt"* ]]; then
              trial_q+=("$path")
              break
            fi
          done <<< "$TRIAL_FILTERS"
        fi
      fi
    done <<< "$trial_hits"
    if [ -n "\${CHECK_FILES:-}" ]; then
      while IFS= read -r cf; do
        case "$cf" in
          deploy/trial.ts|deploy/trial-run.ts|deploy/trial-root.ts|deploy/trial-kit.ts|deploy/trial-help.ts) continue ;;
          deploy/*) trial_q+=("$cf") ;;
        esac
      done <<< "$CHECK_FILES"
    fi
    norm_rel() {
      local base="$1" rel="$2" combined seg out=""
      combined="\${base%/*}/$rel"
      local -a segs=() stack=()
      IFS='/' read -r -a segs <<< "$combined"
      for seg in "\${segs[@]}"; do
        case "$seg" in
          ''|'.') continue ;;
          '..') [ "\${#stack[@]}" -gt 0 ] || return 1; unset "stack[$(( \${#stack[@]} - 1 ))]" ;;
          *) stack+=("$seg") ;;
        esac
      done
      for seg in "\${stack[@]}"; do out="\${out:+$out/}$seg"; done
      printf '%s' "$out"
    }
    trial_seen=$'\\n'
    qi=0
    emitted=0
    while [ "$qi" -lt "\${#trial_q[@]}" ] && [ "$emitted" -lt 24 ]; do
      cur="\${trial_q[$qi]}"
      qi=$((qi + 1))
      [ -n "$cur" ] || continue
      case "$trial_seen" in *$'\\n'"$cur"$'\\n'*) continue ;; esac
      trial_seen+="$cur"$'\\n'
      [ "$(git -C "$d" cat-file -t "\${ct}:\${cur}" 2>/dev/null || true)" = "blob" ] || continue
      sz=$(git -C "$d" cat-file -s "\${ct}:\${cur}" 2>/dev/null || echo 999999)
      [ "$sz" -le 262144 ] || continue
      printf '@trial-src %s ' "$cur"
      git -C "$d" cat-file blob "\${ct}:\${cur}" | base64 | tr -d '\\n\\r'
      printf '\\n'
      emitted=$((emitted + 1))
      while IFS= read -r raw; do
        [ -n "$raw" ] || continue
        spec="\${raw#?}"
        spec="\${spec%?}"
        norm=$(norm_rel "$cur" "$spec" 2>/dev/null) || continue
        case "$norm" in
          deploy/trial.ts|deploy/trial-run.ts|deploy/trial-root.ts|deploy/trial-kit.ts|deploy/trial-help.ts) continue ;;
          deploy/*) ;;
          *) continue ;;
        esac
        for cand in "$norm" "$norm.ts" "$norm.tsx" "$norm.mts" "$norm.js" "$norm.mjs" "$norm/index.ts"; do
          case "$trial_seen" in *$'\\n'"$cand"$'\\n'*) break ;; esac
          if [ "$(git -C "$d" cat-file -t "\${ct}:\${cand}" 2>/dev/null || true)" = "blob" ]; then
            trial_q+=("$cand")
            break
          fi
        done
      done < <(git -C "$d" cat-file blob "\${ct}:\${cur}" 2>/dev/null | grep -oE "[\\"']\\.\\.?/[^\\"'[:space:]?#]+[\\"']" || true)
    done
  fi
fi
printf '@prep-ok\\n'`

/** Runs one command in its own fresh detached worktree with timeout, ICHOR_PROOF cleanup, and capped output. */
const RUN_SCRIPT = (agent: boolean, strict = false, checkHead = false, source = false) => `set -e
${GIT_ENV}
root="$HOME/ichor/proofs"
mkdir -p "$root"
# On a rented machine a command ends with its connection, and each release of Ichor cuts that. So the work goes on by itself, and this only waits for it.
if [ -n "\${ICHOR_RENTED:-}" ] && [ -z "\${ICHOR_ALONE:-}" ] && [ -f "$0" ] && command -v setsid >/dev/null 2>&1; then
  find "$root" -maxdepth 1 -name 'say-*' -mmin +120 -delete 2>/dev/null || true
  say=$(mktemp "$root/say-XXXXXX"); cp "$0" "$say.sh"
  code=0; ICHOR_ALONE=1 setsid bash "$say.sh" </dev/null >"$say" 2>"$say.err" & wait $! || code=$?
  cat "$say"; cat "$say.err" >&2; rm -f -- "$say" "$say.err" "$say.sh"; exit "$code"
fi
d="$root/\${ID:?}.git"
# The number of this process is in the name: what a killed run left behind goes with the next one.
for f in "$root"/wt-*-* "$root"/tmp-*-* "$root"/home-*-*; do
  [ -d "$f" ] || continue
  o=\${f##*/}; o=\${o#*-}; o=\${o%%-*}
  case "$o" in ''|*[!0-9]*) continue ;; esac
  kill -0 "$o" 2>/dev/null || rm -rf -- "$f" 2>/dev/null || true
done
wt=$(mktemp -d "$root/wt-$$-XXXXXX")
out=$(mktemp "$root/out-XXXXXX")
rcf=$(mktemp "$root/rc-XXXXXX")
hf=$(mktemp "$root/hf-XXXXXX")
tf=$(mktemp "$root/tf-XXXXXX")
tf2=$(mktemp "$root/tf2-XXXXXX")
# Only what this one run started is ended. The key alone is the same for two checks of the same code side by side: they ended each other.
mark="$KEY-\${wt##*/wt-}"

# One job at a time on a server, also when Ichor was started again and its last job still runs there. The same job may go on.
# What was already run for exactly this code is not run again.
shop="$root/shop"; mkdir -p "$shop" "$root/done"
find "$root/done" -maxdepth 1 -type f -mmin +1440 -delete 2>/dev/null || true
find "$shop" -maxdepth 1 -name 'preempt-*' -mmin +120 -delete 2>/dev/null || true
# A worker can outlive its controller. The queue has a short handoff
# window. Only the command that actually starts owns its execution timeout.
defer_job() {
  rm -f -- "$out" "$rcf" "$hf" "$tf" "$tf2"; rmdir "$wt"
  echo "@busy-reason $1" >&2; echo @busy; exit 0
}
handoff=5
handoff_at=
if [ -n "\${ICHOR_RENTED:-}" ] && [ -n "\${ICHOR_DOTNET_CANDIDATE:-}" ] && [ -z "\${AFTER_CHECK:-}" ]; then
  handoff_at=${workerMilliseconds}
fi
[ "$LIMIT" -ge "$handoff" ] || handoff="$LIMIT"
if [ -z "\${AFTER_CHECK:-}" ]; then
# Only the actual owner refreshes the start time. A losing retry must
# not extend an abandoned lock's lifetime on another worker.
exec 8>>"$root/done/$KEY.lock"
# A fresh request bypasses the cache but still needs exclusive ownership.
if [ -n "\${RESUMED_BUILD:-}" ]; then
  flock -n 8 || defer_job candidate
else
  flock -w "$handoff" 8 || defer_job job
fi
touch -c "$root/done/$KEY.lock"
if [ -z "\${AGAIN:-}" ]; then
  # What was cut off counts again only for one that would give it the same time.
  # For before runs, ignore timed-out and legacy server caches without provenance (@prov 3).
  known() {
    local f
    if [ "\${ROLE:-now}" = before ]; then
      f="$root/done/$KEY"
      [ -s "$f" ] && grep -qx '@prov 3' "$f" 2>/dev/null || return 1
      printf %s "$f"; return 0
    fi
    f="$root/done/$KEY.e\${EXPECT:-0}"
    if [ -s "$f" ]; then printf %s "$f"; return 0; fi
    if [ -n "\${BOUNDED:-}" ] && [ -s "$root/done/$KEY.$LIMIT" ]; then printf %s "$root/done/$KEY.$LIMIT"; return 0; fi
    return 1
  }
  if had=$(known); then printf '@cached 1\\n'; cat "$had"; rm -f -- "$out" "$rcf" "$hf" "$tf" "$tf2"; rmdir "$wt"; exit 0; fi
fi
fi
waited=0
while [ "$JOB" != light ]; do
  exec 7>"$shop/lock"; flock -w "$handoff" 7 || defer_job job
  other=0
  for f in "$shop"/run-*; do
    [ -e "$f" ] || continue
    if ! kill -0 "\${f##*-}" 2>/dev/null; then rm -f -- "$f" "$shop/preempt-\${f##*-}"
    elif [ "$(cat "$f" 2>/dev/null)" != "$JOB" ]; then other=1; fi
  done
  if [ "$other" -eq 0 ]; then printf '%s' "$JOB" > "$shop/run-$$"; exec 7>&-; break; fi
  exec 7>&-
  waited=$((waited + 1))
  # Another live job owns this workshop. Its own deadline will end it.
  [ "$waited" -le "$handoff" ] || defer_job job
  sleep 1
done

kill_proof_procs() {
  local pids p found i
  pids=$(grep -z -l -F -x -- "ICHOR_PROOF=$mark" /proc/[0-9]*/environ 2>/dev/null | sed 's|/proc/||;s|/environ||') || true
  found=0
  for p in $pids; do
    [ "$p" = "$$" ] && continue
    [ -O "/proc/$p" ] || continue
    kill -TERM "$p" 2>/dev/null || true
    found=1
  done
  if [ "$found" -eq 1 ]; then
    sleep 0.2
    for i in 1 2 3; do
      pids=$(grep -z -l -F -x -- "ICHOR_PROOF=$mark" /proc/[0-9]*/environ 2>/dev/null | sed 's|/proc/||;s|/environ||') || true
      found=0
      for p in $pids; do
        [ "$p" = "$$" ] && continue
        [ -O "/proc/$p" ] || continue
        kill -KILL "$p" 2>/dev/null || true
        found=1
      done
      [ "$found" -eq 0 ] && break
      sleep 0.05
    done
  fi
  # A test starts programs without the mark, such as an Ichor of its own, and leaves them behind when it is cut off. They still stand in the
  # folder of this run, or in one that is gone already. On 25 December 26 of them held 6 of the 8 GB of a rented machine.
  for p in $(find /proc -mindepth 2 -maxdepth 2 -name cwd \\( -lname "$wt" -o -lname "$wt/*" -o -lname "$wt (deleted)" \\) -printf '%h\\n' 2>/dev/null | sed 's|/proc/||'); do
    [ "$p" = "$$" ] || kill -KILL "$p" 2>/dev/null || true
  done
}

cleaned_procs=0
cleanup() {
  [ "\${cleaned_procs:-0}" -eq 1 ] || kill_proof_procs
  rm -f -- "$shop/run-$$" "$shop/preempt-$$" 2>/dev/null || true
  if [ "\${warm_slot:-0}" -eq 1 ]; then
    rm -rf -- "$wt/artifacts/host-startup" "$wt/artifacts/proof" 2>/dev/null || true
  elif [ -n "\${wt:-}" ]; then
    [ -n "$COMPARISON_MAIN" ] || git -C "$d" worktree remove --force "$wt" 2>/dev/null || true
    rm -rf -- "$wt" 2>/dev/null || true
  fi
  [ -z "\${td:-}" ] || rm -rf -- "$td" 2>/dev/null || true
  [ -z "\${hd:-}" ] || rm -rf -- "$hd" 2>/dev/null || true
  rm -f -- "\${out:-}" "\${rcf:-}" "\${hf:-}" "\${tf:-}" "\${tf2:-}" 2>/dev/null || true
}
trap cleanup EXIT
${startupLock}
# A suspended rental can resume after flock granted the lock. Bound the
# whole admission by elapsed wall time, before checkout or any build starts.
if [ -n "$handoff_at" ] && [ $((${workerMilliseconds} - handoff_at)) -gt $((handoff * 1000)) ]; then
  cleaned_procs=1
  defer_job job
fi
${warmDotnetAcquire}
${warmDotnetCheckout}
checkout() {
  if [ "\${warm_slot:-0}" -eq 1 ]; then
    warm_checkout
    return
  fi
  if [ -z "$COMPARISON_MAIN" ]; then
    git -C "$d" worktree add -q --detach "$wt" "$CHECKOUT"
    return
  fi
  # A bare clone has no origin/main by default. Linked worktrees share
  # remote-tracking refs, so give each comparison private refs and borrow
  # just the local object store. Never fetch a moving tip for this proof.
  git check-ref-format "refs/heads/$MAIN_BRANCH" &&
    git clone -q --shared --no-checkout -- "$d" "$wt" &&
    git -C "$wt" update-ref --no-deref "refs/remotes/origin/$MAIN_BRANCH" "$COMPARISON_MAIN" &&
    git -C "$wt" checkout -q --detach "$CHECKOUT"
}
if ! checkout 2>"$out"; then
  printf '@bad-checkout '
  base64 < "$out" | tr -d '\\n\\r'
  printf '\\n@proof-done\\n'
  exit 0
fi
head_sha=$(git -C "$wt" rev-parse HEAD 2>/dev/null ${strict ? "" : `|| printf '%s' "$CHECKOUT"`})
head_tree=$(git -C "$wt" rev-parse 'HEAD^{tree}' 2>/dev/null || true)
copied=()
if [ -n "\${FILES:-}" ]; then
  while IFS= read -r f; do
    [ -z "$f" ] && continue
    if ! git -C "$wt" checkout "$NEW_COMMIT" -- ":(literal)$f" 2>"$out"; then
      printf '@commit %s\\n@tree %s\\n@bad-file %s\\n@bad-detail ' "$head_sha" "$head_tree" "$f"
      base64 < "$out" | tr -d '\\n\\r'
      printf '\\n@proof-done\\n'
      exit 0
    fi
    bsha=$(git -C "$d" rev-parse --verify "\${NEW_COMMIT}:\${f}" 2>/dev/null || git -C "$wt" hash-object -- "$f" 2>/dev/null || true)
    copied+=("$bsha $f")
  done <<< "$FILES"
fi

# A fresh copy has no packages yet, and a test that needs them would fail for nothing. What is written in the lock file is put there first.
# A command may change HOME. Then the small starters of mise find no program, so their real folders come first.
if command -v mise >/dev/null 2>&1; then
  real=$(cd "$wt" && mise bin-paths 2>/dev/null | paste -sd: -) || real=""
  [ -z "$real" ] || export PATH="$real:$PATH"
fi
# A /tmp of its own: every start of bun or node reads the folders above it, and a /tmp with 58,000 left-overs made that take up to 50 seconds
# instead of 0.3 (gamma, 25 December 2026). It also goes away with the job.
# Bash alone expands the command and its pipeline status trap. Older systemd
# versions without literal arguments fall back to normal scheduling.
${buildScope}
own() { "\${scope[@]}" "$@"; }
if [[ "$root" != /tmp/* ]] && td=$(mktemp -d "$root/tmp-$$-XXXXXX") && unshare --user --map-current-user --keep-caps --mount bash -c 'mount --bind "$0" /tmp' "$td" 2>/dev/null; then
  own() { "\${scope[@]}" unshare --user --map-current-user --keep-caps --mount bash -c 'mount --bind "$0" /tmp && exec "$@"' "$td" "$@"; }
fi
packages() {
  [ -f package.json ] && [ ! -e node_modules ] || return 0
  if [ -f bun.lock ] || [ -f bun.lockb ]; then set -- bun install --frozen-lockfile
  elif [ -f pnpm-lock.yaml ]; then set -- pnpm install --frozen-lockfile
  elif [ -f package-lock.json ]; then set -- npm ci --no-audit --no-fund
  elif [ -f yarn.lock ]; then set -- yarn install --frozen-lockfile
  else return 0; fi
  command -v "$1" >/dev/null 2>&1 || return 0
  own env CI=1 ICHOR_PROOF="$mark" timeout -k 5 60 "$@" </dev/null >/dev/null 2>&1 || true
}
${strict ? `[ "$head_sha" = "$CHECKOUT" ] && [ "$head_tree" = "$EXPECTED_TREE" ] || exit 1
cd "$wt"
git diff --quiet HEAD --
# Only explicit repository diagnostics can finish without executing the compiler.
invalid_config() {
  cd "$root"
  printf 'TypeScript configuration: %s' "$1" >"$out"
  printf '@invalid %s\\n@prov 3\\n@commit %s\\n@tree %s\\n' "$KEY" "$head_sha" "$head_tree"
  printf '@code 1\\n@late 0\\n@ms 0\\n@size %s\\n@all ' "$(wc -c < "$out" | tr -d '[:space:]')"
  base64 < "$out" | tr -d '\\n\\r'
  printf '\\n@proof-done\\n'
  exit 0
}
for file in package.json tsconfig.json; do
  [ -f "$file" ] || invalid_config "Restore $file."
done
[ -f bun.lock ] || [ -f bun.lockb ] || invalid_config "Commit a Bun lockfile."
[ ! -e node_modules ] || invalid_config "Remove tracked node_modules before the locked install."
prc=0
own env CI=1 ICHOR_PROOF="$mark" timeout -k 5 15 bun -e '
  import { existsSync, readFileSync } from "node:fs"
  for (const file of ["package.json", "bun.lock"]) {
    if (!existsSync(file)) continue
    const source = readFileSync(file, "utf8")
    try {
      const data = Bun.JSONC.parse(source)
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new SyntaxError()
      if (file === "bun.lock" && (!data.workspaces || !data.packages)) throw new SyntaxError()
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      console.log(file)
      break
    }
  }' </dev/null >"$hf" || prc=$?
if [ "$prc" -eq 124 ]; then printf '@prep-timeout json\\n'; exit 0; fi
if [ "$prc" -eq 137 ]; then printf '@prep-killed json\\n'; exit 0; fi
[ "$prc" -eq 0 ] || exit "$prc"
case "$(cat "$hf")" in
  package.json|bun.lock) invalid_config "Repair invalid $(cat "$hf") before installing dependencies." ;;
  "") ;;
  *) exit 1 ;;
esac
prc=0
own env CI=1 ICHOR_PROOF="$mark" timeout -k 5 90 bun install --frozen-lockfile --ignore-scripts </dev/null >/dev/null || prc=$?
if [ "$prc" -eq 124 ]; then printf '@prep-timeout install\\n'; exit 0; fi
if [ "$prc" -eq 137 ]; then printf '@prep-killed install\\n'; exit 0; fi
[ "$prc" -eq 0 ] || exit "$prc"
[ -x node_modules/.bin/tsc ]
git diff --quiet HEAD --
prc=0
own env CI=1 ICHOR_PROOF="$mark" timeout -k 5 120 bun -e "$COVERAGE" </dev/null >"$hf" || prc=$?
if [ "$prc" -eq 124 ]; then printf '@prep-timeout coverage\\n'; exit 0; fi
if [ "$prc" -eq 137 ]; then printf '@prep-killed coverage\\n'; exit 0; fi
[ "$prc" -eq 0 ] || exit "$prc"
info=$(cat "$hf")
case "$info" in
  "invalid "*) invalid_config "\${info#invalid }" ;;
  no-incremental|"$wt"/*) ;;
  *) exit 1 ;;
esac
cd - >/dev/null
printf '@prepared %s\\n' "$KEY"` : checkHead ? '' : '( cd "$wt" && packages ) || true'}

# A home of its own for each run: nothing of another run is read there, and nothing is written into the real one. Tools and what they have
# fetched are still found where they are.
hd=$(mktemp -d "$root/home-$$-XXXXXX")
real="$HOME"
keep=("HOME=$hd")
set_if() { [ -n "\${!1:-}" ] || [ ! -e "$2" ] || keep+=("$1=$2"); }
set_if MISE_DATA_DIR "$real/.local/share/mise"; set_if MISE_CONFIG_DIR "$real/.config/mise"; set_if MISE_CACHE_DIR "$real/.cache/mise"; set_if MISE_STATE_DIR "$real/.local/state/mise"
set_if PLAYWRIGHT_BROWSERS_PATH "$real/.cache/ms-playwright"; set_if BUN_INSTALL_CACHE_DIR "$real/.bun/install/cache"; set_if npm_config_cache "$real/.npm"
set_if NUGET_PACKAGES "$real/.nuget/packages"; set_if CARGO_HOME "$real/.cargo"; set_if RUSTUP_HOME "$real/.rustup"; set_if GOMODCACHE "$real/go/pkg/mod"
${agent ? agentSetup : 'set_if GIT_CONFIG_GLOBAL "$real/.gitconfig"\n' + journeyTools}
if [ -n "\${AFTER_CHECK:-}" ]; then
  [ "$head_sha" = "$CHECKOUT" ] && [ "$head_tree" = "$EXPECTED_TREE" ] || exit 1
  [ ! -e "$root/after/$PROOF_OF.cancel" ] || exit 1
  touch "$receipt.started"
fi
${source ? cleanBuild : ""}
t0=${workerMilliseconds}
set +e
(
  cd "$wt" ${strict ? "|| exit 1" : ""}
  own env ${agent ? "-i" : ""} CI=1 NO_COLOR=1 ICHOR_PROOF="$mark" "\${keep[@]}" timeout -k 5 "$LIMIT" bash -c 'got_term=0; trap "got_term=1" TERM; bash -c "$1"; rc=$?; [ "$got_term" -eq 0 ] && printf "%d" "$rc" > "$2"' _ "$CMD" "$rcf" </dev/null ${agent ? ">>" : ">"}"$out" 2>&1
)
trc=$?
set -e
t1=${workerMilliseconds}
kill_proof_procs
cleaned_procs=1

ms=$((t1 - t0))
[ "$ms" -lt 0 ] && ms=0
got=$(cat "$rcf" 2>/dev/null || true)
ksafe=\${KEY//[^A-Za-z0-9._:-]/_}
report_early_kill() {
  if [ -e "$shop/preempt-$$" ] || { [ -e "$shop/preempt-key-$ksafe" ] && [ "$shop/preempt-key-$ksafe" -nt "$out" ]; }; then
    rm -f -- "$shop/preempt-$$" "$shop/preempt-key-$ksafe" 2>/dev/null || true
    echo "@busy-reason preempted" >&2
    echo "@busy"
  else
    echo "@killed 137"
  fi
  exit 0
}
${strict ? `if [ -z "$got" ] && [ "$trc" -eq 137 ] && [ "$ms" -lt $((LIMIT * 1000)) ]; then report_early_kill; fi
if [ "$trc" -ne 0 ] || [ -z "$got" ]; then
  printf '@bad-exit %s\\n' "$trc"
  exit 1
fi
[ "$(git -C "$wt" rev-parse HEAD)" = "$head_sha" ] || exit 1
git -C "$wt" diff --quiet HEAD --
if [ "$got" = 0 ] && [ "$info" != no-incremental ]; then [ -s "$info" ]; fi
printf '@executed %s\\n' "$KEY"` : ""}
late=0
code="$got"
# Killed before its time was over: distinguish preemption (@busy) from SIGKILL / possible OOM (@killed 137).
if [ -z "$got" ] && [ "$trc" -eq 137 ] && [ "$ms" -lt $((LIMIT * 1000)) ]; then
  report_early_kill
fi
if [ -z "$got" ] && { [ "$trc" -eq 124 ] || [ "$trc" -eq 137 ]; }; then
  late=1
  code=""
elif [ -z "$got" ]; then
  [ -z "\${AFTER_CHECK:-}" ] || exit 1
  code="$trc"
fi

${agent ? agentFinish : ""}
sz=$(wc -c < "$out" | tr -d '[:space:]')
cap=${SERVER_CAP}
answer() {
printf '@prov 3\\n@commit %s\\n@tree %s\\n' "$head_sha" "$head_tree"
if [ "\${#copied[@]}" -gt 0 ]; then
  for cf in "\${copied[@]}"; do printf '@copied %s\\n' "$cf"; done
fi
printf '@code %s\\n@late %s\\n@ms %s\\n@size %s\\n' "$code" "$late" "$ms" "$sz"
if [ "$sz" -le $((cap * 2)) ]; then
  printf '@all '
  base64 < "$out" | tr -d '\\n\\r'
  printf '\\n'
else
  head -c "$cap" "$out" > "$hf"
  hsz=$(wc -c < "$hf" | tr -d '[:space:]')
  hlb=$(tail -c 1 "$hf" | od -An -tx1 | tr -d ' \\n\\r\\t')
  if [ "$hlb" != "0a" ]; then
    hpart=$(tail -n 1 "$hf" | wc -c | tr -d '[:space:]')
    if [ "$hpart" -lt "$hsz" ]; then
      hkeep=$((hsz - hpart))
      head -c "$hkeep" "$hf" > "$tf2"
      mv "$tf2" "$hf"
      hsz="$hkeep"
    fi
  fi
  tail -c $((cap + 1)) "$out" > "$tf"
  tfb=$(head -c 1 "$tf" | od -An -tx1 | tr -d ' \\n\\r\\t')
  tail -c +2 "$tf" > "$tf2"
  if [ "$tfb" != "0a" ]; then
    tsz0=$(wc -c < "$tf2" | tr -d '[:space:]')
    tfirst=$(head -n 1 "$tf2" | wc -c | tr -d '[:space:]')
    if [ "$tfirst" -lt "$tsz0" ]; then
      tail -c +$((tfirst + 1)) "$tf2" > "$tf"
      mv "$tf" "$tf2"
    fi
  fi
  tsz=$(wc -c < "$tf2" | tr -d '[:space:]')
  omitted=$((sz - hsz - tsz))
  [ "$omitted" -lt 0 ] && omitted=0
  printf '@omitted %s\\n@head ' "$omitted"
  base64 < "$hf" | tr -d '\\n\\r'
  printf '\\n@tail '
  base64 < "$tf2" | tr -d '\\n\\r'
  printf '\\n'
fi
printf '@proof-done\\n'
}
${agent || strict ? "answer; exit 0" : publishAfter}
# What was cut off says nothing for one that gives it longer. But it is kept for now runs: tests that were cut off at four minutes began again after each release
# of Ichor and never came to an end (quests 38 and 57, 26 December 2026). Inconclusive before runs are never cached on disk.
inconclusive=0
if [ "$late" -ne 0 ] || [ -z "$code" ]; then
  inconclusive=1
else
  case "$code" in 124|126|127|128|137|143) inconclusive=1 ;; esac
fi
if [ "\${ROLE:-now}" = before ] && [ "$inconclusive" -eq 0 ] && [ "$code" != "0" ]; then
  # A trial can time out and exit 1. Check before clipping the middle of its log.
  if grep -aiqE '^[[:space:]]*(FAIL[[:space:]]+.*:[[:space:]]*|error:[[:space:]]*)?Timed out waiting for:' "$out"; then
    printf '@trial-timeout 1\\n'
    inconclusive=1
  elif grep -qiE 'Cannot find module|Cannot find package|ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|ModuleNotFoundError|ImportError|ModuleNotFound|Module not found|Failed to resolve import|Could not resolve|Script not found|Export named .* not found in module|No matching export in .* for import|does not provide an export named|Cannot use import statement|error TS(2307|2305|2724):|command not found|mise ERROR|No space left on device|Cannot allocate memory|No scenario matched|fatal: *(pathspec|bad revision|reference is not a tree|invalid reference|not a git repository)|error: *pathspec' "$out" 2>/dev/null; then
    inconclusive=1
  fi
fi
if [ "\${ROLE:-now}" = before ] && [ "$inconclusive" -eq 1 ]; then
  answer
elif [ "$late" -eq 0 ] || [ -n "\${BOUNDED:-}" ]; then
  to="$root/done/$KEY.e$code"
  [ "$ROLE" != before ] || to="$root/done/$KEY"
  [ "$late" -eq 0 ] || to="$root/done/$KEY.$LIMIT"
  ${source ? `if [ -n "$observed" ] && [ "$trc" = 0 ] && [ "$got" = 1 ] && [ "$late" = 0 ] && clean_checkout && source_diagnostics; then
    printf '@clean-build %s\\n' "$KEY"
  fi` : ""}
  answer > "$to.new"
  mv "$to.new" "$to"
  # A key can be checked again for a later push. Link this exact completed
  # receipt to its dispatch. Replacing the receipt invalidates the link.
  if [[ "\${RELEASE_DISPATCH:-}" =~ ^[0-9a-f-]{36}$ ]]; then
    ln -- "$to" "$root/done/$KEY.landing-$RELEASE_DISPATCH" 2>/dev/null || true
  fi
  cat "$to"
else
  answer
fi`

type PrepInfo = {
  commitSha: string
  commitTree: string
  baseShas: Map<string, string>
  baseTrees: Map<string, string>
  files: Map<string, string>
  missing: Set<string>
  trials?: TrialCandidate
}

async function prepRepo(
  server: Server,
  p: Project,
  commit: string,
  bases: string[],
  filesToCheck: string[],
  trialFilters: readonly string[] = [],
  expectedTree?: string,
  repo?: string | WorkspaceRepo,
): Promise<PrepInfo | ProofWait> {
  const scanTrials = trialFilters.length > 0
  const pruneMin = Math.max(1, Math.round(timing.pruneHours * 60))
  const target = repoTarget(p, repo)
  const env: Record<string, string> = {
    ID: repoId(target.id),
    URL: target.url,
    COMMIT: commit,
    PRUNE_MIN: String(pruneMin),
    ...(expectedTree && { VERIFY_CANDIDATE: "1" }),
    ...(bases.length ? { BASES: bases.join(" ") } : {}),
    ...(filesToCheck.length ? { CHECK_FILES: filesToCheck.join("\n") } : {}),
    ...(scanTrials ? { TRIAL_SCAN: "1", TRIAL_FILTERS: trialFilters.join("\n") } : {}),
  }
  const r = await run(server, PREP_SCRIPT, env, "", 180_000).catch(e => ({ ok: false, out: "", err: String(e) }))
  if (expectedTree && !r.ok && r.out.trim() === "@missing-candidate" && !("lost" in r && r.lost)) {
    return { wait: "The checked commit is unavailable after fetching.", cause: "git", missingCandidate: true }
  }
  if (!r.ok || !/^@prep-ok$/m.test(r.out)) {
    const detail = r.err || "The server did not finish preparing the repository."
    const isAuth = GIT_AUTH.test(detail)
    const isGit = isAuth || /\b(git|fatal:|repository|ref|object|fetch|clone)\b/i.test(detail)
    return {
      wait: isGit ? `Git waits: ${detail}` : `Server ${server.id} failed: ${detail}`,
      cause: isAuth ? "owner" : isGit ? "git" : "room",
      ...(isAuth && { owner: true }),
    }
  }
  if (expectedTree !== undefined && (("lost" in r && r.lost) || !sameGitObjectFormat(commit, expectedTree)
    || r.out.replace(/\n$/, "") !== `@commit-sha ${commit}\n@commit-tree ${expectedTree}\n@prep-ok`)) {
    return { wait: "The worker did not confirm the requested commit and tree.", cause: "room" }
  }
  const commitSha = /^@commit-sha ([0-9a-fA-F]+)$/m.exec(r.out)?.[1] ?? commit
  const commitTree = /^@commit-tree ([0-9a-fA-F]+)$/m.exec(r.out)?.[1]
  if (!commitTree) return { wait: `Server ${server.id} gave no commit tree.`, cause: "room" }
  const baseShas = new Map([...r.out.matchAll(/^@base-sha (\S+) ([0-9a-f]+)$/gm)].map(m => [m[1]!, m[2]!]))
  const baseTrees = new Map([...r.out.matchAll(/^@base-tree (\S+) ([0-9a-f]+)$/gm)].map(m => [m[1]!, m[2]!]))
  const files = new Map<string, string>()
  const missing = new Set<string>()
  const trialBlobs = new Map<string, string>()
  const trialScenarios = new Map<string, string[]>()
  const trialSources = new Map<string, string>()
  for (const line of r.out.split("\n")) {
    if (line.startsWith("@file ")) {
      const sp = line.indexOf(" ", 6)
      if (sp > 6) files.set(line.slice(sp + 1), line.slice(6, sp))
    } else if (line.startsWith("@missing ")) {
      missing.add(line.slice(9))
    } else if (line.startsWith("@trial-file ")) {
      const sp = line.indexOf(" ", 12)
      if (sp > 12) trialBlobs.set(line.slice(sp + 1), line.slice(12, sp))
    } else if (line.startsWith("@trial-line ")) {
      const tab = line.indexOf("\t", 12)
      if (tab > 12) {
        const path = line.slice(12, tab)
        const name = readScenarioName(line.slice(tab + 1))
        if (name) {
          const list = trialScenarios.get(path)
          if (list) list.push(name)
          else trialScenarios.set(path, [name])
        }
      }
    } else if (line.startsWith("@trial-src ")) {
      const sp = line.indexOf(" ", 11)
      if (sp > 11) {
        const path = line.slice(11, sp)
        const b64 = line.slice(sp + 1)
        trialSources.set(path, new TextDecoder("utf-8", { fatal: false }).decode(Buffer.from(b64, "base64")))
      }
    }
  }
  const trials = scanTrials && (trialBlobs.size || trialScenarios.size || trialSources.size)
    ? { blobs: trialBlobs, scenarios: trialScenarios, ...(trialSources.size ? { sources: trialSources } : {}) }
    : undefined
  return { commitSha, commitTree, baseShas, baseTrees, files, missing, ...(trials ? { trials } : {}) }
}

async function makeErrorRun(
  p: Project,
  serverId: string,
  spec: RunSpec,
  error: string,
  rawDetail = "",
  actualCommit?: string,
  actualTree?: string,
): Promise<ProofRun> {
  const cleanErr = hide(error).trim()
  const detailText = rawDetail ? sanitizeOutput({ all: rawDetail }) : ""
  const body = detailText && detailText !== cleanErr ? `${cleanErr}\n${detailText}` : cleanErr
  const commit = actualCommit || spec.checkout
  const hiddenCmd = hide(spec.cmd).replace(/\r?\n/g, " ")
  const header = [
    `$ ${hiddenCmd}`,
    `error · 0.0s · ${serverId} · ${(commit || spec.requested || "unknown").slice(0, 8)}`,
  ].join("\n")
  const docText = body ? `${header}\n\n${body}` : `${header}\n`
  let outId: string | undefined
  try {
    const media = await keep(new TextEncoder().encode(docText), {
      name: `proof-${(commit || "error").slice(0, 8)}.txt`,
      by: "ichor",
      project: p.id,
      type: "text/plain",
    })
    outId = media.id
  } catch (e) {
    console.warn("Proof error output could not be stored:", e instanceof Error ? e.message : String(e))
  }
  return {
    key: spec.key,
    commit,
    requested: spec.requested,
    tree: actualTree || spec.tree,
    code: null,
    error: cleanErr,
    ...(spec.role === "before" ? { files: spec.fileManifest.map(f => ({ ...f })), from: spec.newCommit } : {}),
    reused: false,
    cache: "fresh",
    ms: 0,
    at: Date.now(),
    server: serverId,
    last: lastNonEmptyLine(body) || cleanErr.slice(0, 200),
    ...(outId ? { out: outId } : {}),
  }
}

/** The caller holds the workshop or a separate owned retry slot. Never use the ordinary tree cache or retry policies. */
export async function independentTypecheck(p: Project, server: Server, commit: string, tree: string, cmd: string, coverage: string, beside = false): Promise<RunResult> {
  if (!sameGitObjectFormat(commit, tree) || !coverage.trim() || !cmd.trim()) return { wait: "Incomplete TypeScript request.", cause: "room" }
  if (!worker(server) || !worker(get("server", server.id) ?? server)) return { wait: "TypeScript needs a worker.", cause: "room" }
  const prep = await prepRepo(server, p, commit, [], [], [], tree)
  if ("wait" in prep) return prep
  return executeRun(server, p, {
    role: "now", key: crypto.randomUUID(), checkout: prep.commitSha, requested: commit, tree: prep.commitTree,
    newCommit: commit, files: [], fileManifest: [], cmd, coverage, limitSec: limitSeconds({ minutes: 5 }),
  }, `${repoId(p.id)}:${commit}`, true, beside)
}

export type TypecheckReason =
  | "ok"
  | "id-format"
  | "prefix"
  | "format"
  | "ms-limit"
  | "base64"
  | "size"
  | "invalid-shape"
  | "nonempty-zero"
  | `bad-exit:${number}`

// Bind both stages to this invocation. Reject duplicate, missing and cached fields,
// including an empty exit code (Number("") would silently turn it into success).
export function completeTypecheck(
  answer: string,
  spec: Pick<RunSpec, "key" | "requested" | "checkout" | "tree" | "limitSec">,
): TypecheckReason {
  if (!sameGitObjectFormat(spec.requested, spec.checkout, spec.tree) || spec.requested !== spec.checkout) return "id-format"
  const invalid = answer.startsWith("@invalid ")
  const stage = invalid ? `@invalid ${spec.key}` : `@prepared ${spec.key}\n@executed ${spec.key}`
  const prefix = `${stage}\n@prov 3\n@commit ${spec.checkout}\n@tree ${spec.tree}\n`
  if (!answer.startsWith(prefix)) return "prefix"
  const rest = answer.slice(prefix.length)
  const match = /^@code ([012])\n@late 0\n@ms (\d+)\n@size (\d+)\n(?:@all (\S*)|@omitted (\d+)\n@head (\S*)\n@tail (\S*))\n@proof-done\n?$/.exec(rest)
  if (!match) {
    const codeMatch = /^@code (\d+)\n/.exec(rest)
    if (codeMatch && Number.isSafeInteger(Number(codeMatch[1]))) {
      const n = Number(codeMatch[1])
      if (n !== 0 && n !== 1 && n !== 2) return `bad-exit:${n}`
    }
    return "format"
  }
  if (!Number.isSafeInteger(Number(match[2])) || Number(match[2]) >= spec.limitSec * 1000) return "ms-limit"
  let size = Number(match[5] ?? 0)
  for (const text of [match[4], match[6], match[7]]) {
    if (text === undefined) continue
    const bytes = Buffer.from(text, "base64")
    if (bytes.toString("base64") !== text) return "base64"
    size += bytes.length
  }
  if (!Number.isSafeInteger(size) || size !== Number(match[3])) return "size"
  if (invalid) {
    return match[1] === "1" && match[2] === "0" && !!match[4]
      && /^TypeScript configuration: .+$/.test(Buffer.from(match[4], "base64").toString())
      ? "ok"
      : "invalid-shape"
  }
  return match[1] !== "0" || match[4] === "" ? "ok" : "nonempty-zero"
}

/** A native build can wait for memory while the workshop is retired,
 * reassigned or removed from the workspace. A new reading under the same
 * server ID must never authorize the old submission. */
function assignedBuild(p: Project, on: Server) {
  const project = get("project", p.id), s = get("server", on.id)
  if (!project || project.archived || !s || !sameWorker(on, s) || !takes(project, s)) return false
  const r = s.rented
  if (!r) return true
  const policy = get("settings", "main"), rent = rentOf(project.id)
  return !!r.shop && !r.drain && r.recoveryUntil === undefined && r.made === on.rented?.made &&
    r.key === on.rented?.key && rent.use !== "write" && (!policy || (rent.on && !policy.rent_state?.halted))
}

async function executeRun(
  server: Server,
  p: Project,
  spec: RunSpec,
  job: string,
  /** What was found out before does not count. */
  anew = false,
  /** Another job works on that server, and this one neither waits for it nor ends it. */
  beside = false,
  repo?: string | WorkspaceRepo,
): Promise<RunResult> {
  // Explicit standalone runners have no fleet telemetry. Every held workshop
  // and every independent compiler shares the registered worker's budget.
  // The generated comparison includes both branches and may define an
  // unused startup helper. Reserve for what this checkout actually runs.
  const checkHead = !!spec.comparisonBuild && spec.role === "now"
  const build = spec.coverage ? "independent" : checkHead || !(server.load || get("server", server.id)) ? undefined
    : spec.comparisonBuild ?? plannedBuild(spec.cmd)
  const target = repoTarget(p, repo)
  const candidate = build === "dotnet" || build === "bryta-startup"
    ? sha256(JSON.stringify([target.id, spec.checkout])) : undefined
  // A controller restart can lose the answer while the worker completes
  // and caches the run. Reading it needs no compiler, even under pressure.
  const request = spec.guard
  const release = candidate ? request?.dispatch?.(spec) : undefined
  // Only the exact generated release scripts acquire the shared port at
  // each host start. Unknown commands still hold it for the whole run.
  const stagedStartup = !!release && build === "bryta-startup"
  const guard = candidate && (request || server.rented || get("project", p.id)) ? { ...request,
    current: () => (release ? release.active() : !request || request.current()) && assignedBuild(p, server),
  } : request
  const recheck = guard && candidate ? () => { if (!guard.current()) throw new Error(WAIT_SHOP) } : undefined
  const prior = guard?.attempt
  const same = prior?.server === server.id && prior.instance === server.rented?.instance ? prior : undefined
  let ignoreCache = false
  if (candidate && !anew && guard?.resume && (same || !buildSlots(get("server", server.id) ?? server))) {
    const current = guard.current
    const held = busyProof(server.id, "@busy-reason candidate")
    if (!current()) return { wait: WAIT_SHOP, cause: "room" }
    const cached = await followBuildReceipt(spec.key, !!same && spec.role === "now", current, () =>
      run(server, readBuildReceipt, {
        READ_PROOF: spec.key, ROLE: spec.role, SAME_ATTEMPT: same ? "1" : "0",
        ...(same && spec.bounded && { READ_LIMIT: String(spec.limitSec) }),
      }, "", 25_000, recheck).catch(() => undefined))
    if (!current()) return { wait: WAIT_SHOP, cause: "room" }
    if (cached?.ok && !cached.lost) {
      if (cached.out.trim() === `@running ${spec.key}`) return held
      ignoreCache = !!cached.out
      if (buildReceiptMatches(cached.out, spec, same?.started)) {
        const result = await parseAnswer(server, p, spec, cached)
        // The same attempt already used up its time there. It stays unproven, exactly as if the reply had arrived.
        const cutoff = "run" in result && spec.role === "now" && !!same && !!spec.bounded && !!result.run.late
        if ("run" in result && !result.failure && result.run.out && (cutoff || canReuseCachedRun(result.run,
            { role: spec.role, tree: spec.tree, files: spec.fileManifest, expectedExit: spec.expectedExit }) &&
            (spec.role === "before" || result.run.code === 0 || await guard.failed?.(result.run)))) {
          if (!current()) return { wait: WAIT_SHOP, cause: "room" }
          console.info("Recovered worker build", server.id, spec.checkout.slice(0, 10), spec.role, "exit", result.run.code, "ms", result.run.ms)
          return result
        }
      }
    }
  }
  const earlier = release?.source ? [release.source] : !anew && guard?.resume ? guard.earlier : undefined
  if (candidate && guard && earlier?.length) {
    // A controller restart can move a pending build while its original
    // worker still holds the exact command lock. Read only, in parallel.
    const replies = await Promise.all(earlier.map(async ({ on, started }) => {
      const until = started + (spec.limitSec + 300) * 1000
      const valid = () => guard.current() && Date.now() >= started && Date.now() < until && assignedBuild(p, on)
      if ((!release && on.id === server.id) || !valid()) return
      // A former owned worker can still own this command's lock. A lock
      // probe cannot grant proof, even if the worker returns a receipt.
      const lockOnly = !release && !on.rented
      const receipt = await run(on, readBuildReceipt, {
        READ_PROOF: spec.key, ROLE: spec.role, SAME_ATTEMPT: "0", LOCK_LIFETIME: String(spec.limitSec + 300),
        ...(lockOnly ? { READ_RELEASE: "lock" } : release?.source && { READ_RELEASE: release.source.id ?? "lock" }),
      }, "", Math.max(1, Math.min(25_000, until - Date.now())), () => { if (!valid()) throw new Error(WAIT_SHOP) }).catch(() => undefined)
      if (receipt?.ok && !receipt.lost) return { on, receipt, valid, lockOnly }
    }))
    if (!guard.current()) return { wait: WAIT_SHOP, cause: "room" }
    for (const reply of replies) {
      if (!reply?.valid() || reply.receipt.out.trim() !== `@running ${spec.key}`) continue
      guard.follow?.(reply.on.id)
      return busyProof(reply.on.id, "@busy-reason candidate")
    }
    for (const reply of replies) {
      if (!reply?.valid() || reply.lockOnly || (release && !release.source?.id) || !buildReceiptMatches(reply.receipt.out, spec)) continue
      const result = await parseAnswer(reply.on, p, spec, reply.receipt)
      if (!guard.current()) return { wait: WAIT_SHOP, cause: "room" }
      if (release && "run" in result && result.run.last !== (spec.role === "before"
          ? "Every check fails on the old code." : `Verified Bryta ${spec.checkout} on ${spec.comparisonMain}`)) continue
      if (reply.valid() && "run" in result && !result.failure && result.run.out &&
          (spec.role === "before" || result.run.code === 0) && canReuseCachedRun(result.run,
            { role: spec.role, tree: spec.tree, files: spec.fileManifest, expectedExit: spec.expectedExit })) return result
    }
    if (release) ignoreCache = true
  }
  return withServerSlot(server.id, async hold => {
    const issued = release?.start(server)
    if (release && !issued) return { wait: WAIT_SHOP, cause: "room" }
    const source = !!(guard?.sourceFailure && candidate && spec.role === "now" && !anew && !spec.afterAttempt)
    const env: Record<string, string> = {
      ...(source && { EXPECTED_TREE: spec.tree }),
      ID: repoId(target.id),
      ...(issued && { RELEASE_DISPATCH: issued }),
      ROLE: spec.role,
      ...(candidate && guard?.resume && { RESUMED_BUILD: "1" }),
      COMPARISON_MAIN: spec.comparisonMain ?? "",
      MAIN_BRANCH: target.branch,
      ...(hold?.candidate && { ICHOR_BUILD_CPUS: String(hold.cpus), ICHOR_DOTNET_CANDIDATE: hold.candidate }),
      ...(candidate && spec.role === "now" && !spec.files.length && !spec.coverage && !spec.afterAttempt && usesWarmDotnet(spec.cmd) && { ICHOR_WARM_DOTNET: "1" }),
      ...(build === "bryta-startup" && { ICHOR_BRYTA_STARTUP: stagedStartup ? "step" : "1" }),
      ...(spec.coverage && { COVERAGE: spec.coverage, EXPECTED_TREE: spec.tree, FILES: "", NODE_OPTIONS: "--max-old-space-size=4096" }),
      CHECKOUT: spec.checkout,
      NEW_COMMIT: spec.newCommit,
      CMD: proofShell(spec.cmd),
      ...(usesJourney(target, spec.cmd) && { ICHOR_JOURNEY: "1" }),
      KEY: spec.key,
      LIMIT: String(spec.limitSec),
      EXPECT: String(spec.expectedExit ?? 0),
      ...(spec.bounded ? { BOUNDED: "1" } : {}),
      // Several jobs may run on a rented machine at once, so there none waits for another.
      JOB: server.rented || beside ? "light" : job,
      // Its cores are all for tests, so the whole check may use every one of them.
      ...(server.rented && { ICHOR_RENTED: "1" }),
      PROOF_OF: spec.afterAttempt ? afterOwner(server, p, spec.checkout, spec.afterAttempt.id) : job,
      AFTER_CHECK: spec.afterAttempt ? "1" : "",
      ...(spec.afterAttempt && { EXPECTED_TREE: spec.tree, FILES: "" }),
      ...(anew || ignoreCache ? { AGAIN: "1" } : {}),
      ...(spec.files.length ? { FILES: spec.files.join("\n") } : {}),
    }
    const outerMs = spec.limitSec * 1000 + 300_000
    const script = RUN_SCRIPT(!!agentProof(p, spec.cmd), !!spec.coverage, checkHead, source)
    const r = await run(server, spec.afterAttempt ? afterWorker(script) : script, env, "", outerMs, recheck).catch(e => ({ ok: false, out: "", err: String(e) }))
    if (spec.afterAttempt && (!r.ok || ("lost" in r && r.lost) || afterTree(r.out, spec.key, spec.checkout) !== spec.tree))
      return { wait: "Waiting for the worker's post-release result.", cause: "room" }
    return parseAnswer(server, p, spec, r)
  }, job === "light", stagedStartup ? "dotnet" : build, candidate, guard)
}

async function parseAnswer(server: Server, p: Project, spec: RunSpec, r: Awaited<ReturnType<typeof run>>): Promise<RunResult> {
    const probe = agentProof(p, spec.cmd)
    if (probe && (!r.ok || /^@agent-unavailable$/m.test(r.out) || !/^@proof-done$/m.test(r.out))) return agentWait
    if (spec.coverage) {
      const prepTimeout = /^@prep-timeout (json|install|coverage)$/m.exec(r.out)?.[1]
      if (prepTimeout) {
        return { wait: `The worker timed out during TypeScript preparation (${prepTimeout}).`, cause: "room", reason: `prep-timeout:${prepTimeout}` }
      }
      const prepKilled = /^@prep-killed (json|install|coverage)$/m.exec(r.out)?.[1]
      if (prepKilled) {
        return { wait: `The worker killed TypeScript preparation (${prepKilled}).`, cause: "room", reason: `prep-killed:${prepKilled}` }
      }
    }
    if (/^@killed 137$/m.test(r.out)) {
      return { wait: `Server ${server.id} killed the command (SIGKILL / possible OOM).`, cause: "room", ...(spec.coverage && { reason: "bad-exit:137" }) }
    }
    if (/^@busy$/m.test(r.out)) return busyProof(server.id, r.err)
    if (!r.ok || !/^@proof-done$/m.test(r.out)) {
      const badExit = spec.coverage ? /^@bad-exit (\d+)$/m.exec(r.out)?.[1] : undefined
      const detail = r.err || "The connection ended before the command finished."
      // Preparation and execution can return the same error. Only the latter spent a suite attempt.
      return {
        wait: `Server ${server.id} failed: ${detail}`,
        cause: "room",
        ...(((!r.ok && r.err === "It took too long.") || badExit === "124") && { executionTimeout: true }),
        ...(badExit && { reason: `bad-exit:${badExit}` }),
      }
    }
    if (spec.coverage) {
      if ("lost" in r && r.lost) {
        return { wait: "The worker did not confirm a fresh TypeScript run.", cause: "room", reason: "lost" }
      }
      const check = completeTypecheck(r.out, spec)
      if (check !== "ok") {
        return { wait: `The worker did not confirm a fresh TypeScript run (${check}).`, cause: "room", reason: check }
      }
    }
    const decodeB64 = (b64: string) => new TextDecoder("utf-8", { fatal: false }).decode(Buffer.from(b64, "base64"))
    const observedCommit = /^@commit ([0-9a-fA-F]+)$/m.exec(r.out)?.[1]
    const observedTree = /^@tree ([0-9a-fA-F]+)$/m.exec(r.out)?.[1]
    if (spec.coverage && (!sameGitObjectFormat(spec.requested, spec.tree, observedCommit, observedTree)
      || observedCommit !== spec.requested || observedTree !== spec.tree)) {
      return { wait: "The TypeScript checkout did not match the request.", cause: "room" }
    }
    const actualCommit = observedCommit ?? spec.checkout
    const actualTree = observedTree ?? spec.tree

    const badCheckout = /^@bad-checkout (.*)$/m.exec(r.out)?.[1]
    if (badCheckout !== undefined) {
      const detail = decodeB64(badCheckout)
      const err = `Could not check out commit ${spec.requested.slice(0, 12)}.`
      return { run: await makeErrorRun(p, server.id, spec, err, detail, actualCommit, actualTree) }
    }
    const badFile = /^@bad-file (.*)$/m.exec(r.out)?.[1]
    if (badFile) {
      const detailB64 = /^@bad-detail (.*)$/m.exec(r.out)?.[1] ?? ""
      const detail = detailB64 ? decodeB64(detailB64) : ""
      const err = `File "${badFile}" could not be checked out from the new commit.`
      return { run: await makeErrorRun(p, server.id, spec, err, detail, actualCommit, actualTree) }
    }

    const lateStr = /^@late ([01])$/m.exec(r.out)?.[1]
    const codeStr = /^@code (.*)$/m.exec(r.out)?.[1]
    const msStr = /^@ms (\d+)$/m.exec(r.out)?.[1]
    if (!lateStr || codeStr === undefined || !msStr) {
      return { wait: `Server ${server.id} gave an incomplete proof answer.`, cause: "room" }
    }
    const late = lateStr === "1"
    const code = late ? null : Number(codeStr)
    if (!late && !Number.isInteger(code)) {
      return { wait: `Server ${server.id} gave an invalid exit code.`, cause: "room" }
    }
    const ms = Number(msStr)
    const fromServerCache = /^@cached 1$/m.test(r.out)

    const copiedFiles: ProofFile[] = []
    if (spec.role === "before") {
      for (const line of r.out.split("\n")) {
        if (!line.startsWith("@copied ")) continue
        const rest = line.slice(8)
        const sp = rest.indexOf(" ")
        if (sp >= 0) {
          const blob = rest.slice(0, sp)
          const path = rest.slice(sp + 1)
          if (path) {
            const expectedBlob = spec.fileManifest.find(f => f.path === path)?.blob
            copiedFiles.push({ path, ...(blob || expectedBlob ? { blob: blob || expectedBlob } : {}) })
          }
        }
      }
    }
    const finalFiles = spec.role === "before"
      ? (copiedFiles.length ? copiedFiles : spec.fileManifest.map(f => ({ ...f })))
      : undefined

    const allMatch = /^@all (.*)$/m.exec(r.out)
    const rawAll = allMatch ? decodeB64(allMatch[1]!) : undefined
    const rawHead = allMatch ? undefined : decodeB64(/^@head (.*)$/m.exec(r.out)?.[1] ?? "")
    const rawTail = allMatch ? undefined : decodeB64(/^@tail (.*)$/m.exec(r.out)?.[1] ?? "")
    let outputText = rawAll !== undefined
      ? sanitizeOutput({ all: rawAll })
      : sanitizeOutput({
          head: rawHead,
          tail: rawTail,
          omittedBytes: Number(/^@omitted (\d+)$/m.exec(r.out)?.[1] ?? 0),
        })
    const outputError = spec.role === "before" && !late && code !== null && code !== (spec.expectedExit ?? 0)
      ? (classifyBeforeOutputFailure(outputText)
        ?? classifyBeforeOutputFailure(dropLeadingKeyTail(cleanText(rawAll !== undefined ? rawAll : `${rawHead ?? ""}\n${rawTail ?? ""}`)))
        ?? (/^@trial-timeout 1$/m.test(r.out) ? "Trial timed out waiting for a condition." : undefined))
      : undefined

    const evidence = probe ? decodeB64(/^@agent (.*)$/m.exec(r.out)?.[1] ?? "") : ""
    const unavailable = probe && code === 0 && providerWait(probe, evidence)
    if (unavailable) return unavailable
    const invalidConfig = spec.coverage && r.out.startsWith("@invalid ")
    const failure = invalidConfig ? outputText
      : spec.coverage ? outputText.split("\n").find(line => /\berror TS\d+:/.test(line))
      : !probe || late ? undefined
      : code !== 0 ? `Agent proof exited with ${code}, expected 0.` : agentFailure(probe, evidence)
    if (probe) outputText = cutMiddle([outputText, sanitizeOutput({ all: evidence }), failure].filter(Boolean).join("\n"), undefined)
    const hiddenCmd = hide(spec.cmd).replace(/\r?\n/g, " ")
    const header = [
      invalidConfig ? "TypeScript configuration check failed before compilation" : `$ ${hiddenCmd}`,
      `exit ${code === null ? "timeout" : code} · ${(ms / 1000).toFixed(1)}s · ${server.id} · ${actualCommit.slice(0, 8)}`,
    ].join("\n")
    const docText = outputText ? `${header}\n\n${outputText}` : `${header}\n`

    let outId: string | undefined
    try {
      const media = await keep(new TextEncoder().encode(docText), {
        name: `proof-${actualCommit.slice(0, 8)}.txt`,
        by: "ichor",
        project: p.id,
        type: "text/plain",
      })
      outId = media.id
    } catch (e) {
      console.warn("Proof output could not be stored:", e instanceof Error ? e.message : String(e))
    }

    const proofRun: ProofRun = {
      key: spec.key,
      commit: actualCommit,
      ...(spec.comparisonMain && { comparisonMain: spec.comparisonMain }),
      requested: spec.requested,
      tree: actualTree,
      code,
      ...(late ? { late: true } : {}),
      ...(outputError ? { error: outputError } : {}),
      ...(finalFiles !== undefined ? { files: finalFiles, from: spec.newCommit } : {}),
      reused: fromServerCache,
      cache: fromServerCache ? "server" : "fresh",
      ms,
      at: Date.now(),
      server: server.id,
      last: outputError || lastNonEmptyLine(outputText),
      ...(outId ? { out: outId } : {}),
    }
    if (spec.guard?.sourceFailure && spec.role === "now" && !r.lost && !fromServerCache &&
        !failure && outId && rawAll && ms < spec.limitSec * 1000 && assignedBuild(p, server)) {
      // The ordinary parser tolerates legacy headers. A portable failure needs
      // the complete direct reply and the actual observed checkout.
      const prefix = `@clean-build ${spec.key}\n@prov 3\n@commit ${spec.checkout}\n@tree ${spec.tree}\n@code 1\n@late 0\n@ms ${ms}\n`
      const bytes = Buffer.from(rawAll)
      if (r.out.trimEnd() === prefix + `@size ${bytes.length}\n@all ${bytes.toString("base64")}\n@proof-done`)
        spec.guard.sourceFailure.record(proofRun, docText)
    }
    return { run: proofRun, failure }
}

function runOrReuse(
  server: Server,
  p: Project,
  spec: RunSpec,
  job: string,
  resumed?: readonly Pick<Quest, "id" | "proofs">[],
  repo?: string | WorkspaceRepo,
): Promise<RunResult> {
  if (agentProof(p, spec.cmd)) return executeRun(server, p, spec, job, true, false, repo)
  // Compare the key produced by executionKey after preparation. A compiler
  // failure is never a successful cache hit or a substitute for the old side.
  if (spec.guard?.sourceFailure && spec.role === "now" && !spec.comparisonBuild && !spec.afterAttempt &&
      !spec.expectedExit && spec.guard.current() && assignedBuild(p, server)) {
    const run = spec.guard.sourceFailure.previous()
    // What a rental said counts only there. Another worker has other tools and compiles it itself.
    const source = run && get("server", run.server)
    if (run?.code === 1 && source?.on && (source.id === server.id || (!server.rented && !source.rented)) &&
        run.key === spec.key && run.commit === spec.checkout && run.requested === spec.requested &&
        run.tree === spec.tree && run.comparisonMain === spec.comparisonMain && run.ms < spec.limitSec * 1000) {
      return Promise.resolve({ run: cloneProofRun(run, { reused: true, cache: "store", cacheFrom: `quest:${spec.guard.sourceFailure.quest}:shared-0` }) })
    }
  }
  const cached = findCachedRun(p.id, resumed, spec)
  if (cached) {
    return Promise.resolve({
      run: cloneProofRun(cached.run, {
        requested: spec.requested,
        reused: true,
        cache: "store",
        cacheFrom: cached.from,
      }),
    })
  }
  const existing = inflight.get(spec.key)
  if (existing) {
    return existing.then(res =>
      "run" in res
        ? { run: cloneProofRun(res.run, { requested: spec.requested, reused: true, cache: "inflight" }) }
        : res,
    )
  }
  const promise = executeRun(server, p, spec, job, false, false, repo).finally(() => {
    if (inflight.get(spec.key) === promise) inflight.delete(spec.key)
  })
  inflight.set(spec.key, promise)
  return promise
}

function nowFailed(what: Prove, now: ProofRun): boolean {
  const expected = what.exit ?? 0
  return !!now.error || !!now.late || now.code === null || now.code !== expected
}

export const lightServers = (p: Project) => {
  // It takes seconds and somebody waits for it, so it goes where the least is going on, rented or not.
  const part = (s: Server) => (s.load?.load1 ?? 0) / Math.max(1, s.load?.cores ?? 1)
  return shopServers(p).sort((a, b) => part(a) - part(b))
}

export const lightShop = (p: Project): Shop | { wait: string; cause?: WaitCause; owner?: boolean } => {
  const server = lightServers(p)[0]
  return server ? { server, leave: () => {} } : shopWait(p)
}

/** Inspect the assigned worker without preparing a checkout, waking a rental or submitting a command. */
export async function readAfterAttempt(server: Server, p: Project, commit: string, what: Prove, attempt: AfterAttempt):
  Promise<{ state: "running" | "absent" | "unknown" } | { state: "done"; proof: Proof }> {
  const key = afterKey(server, p, commit, what, attempt)
  const current = get("server", server.id) ?? server
  if (!key || !server.on || !worker(server) || !worker(current) || !current.on || agentProof(p, what.run) ||
      (current.rented && current.rented.state !== "awake") || current.rented?.instance !== server.rented?.instance)
    return { state: "unknown" }
  const r = await run(server, readAfter, { KEY: key }, "", 15_000).catch(() => undefined)
  if (!r?.ok || r.lost) return { state: "unknown" }
  if (r.out.trim() === "@running") return { state: "running" }
  if (r.out.trim() === "@absent") return { state: "absent" }
  const tree = afterTree(r.out, key, commit)
  if (!tree) return { state: "unknown" }
  const result = await parseAnswer(server, p, {
    role: "now", key, checkout: commit, requested: commit, tree, newCommit: commit, files: [], fileManifest: [],
    cmd: what.run!, expectedExit: what.exit, limitSec: attempt.limitSec, afterAttempt: attempt,
  }, r)
  if (!("run" in result)) return { state: "unknown" }
  const now = result.run
  return { state: "done", proof: { id: "P1", what: { ...what, run: hide(what.run!) }, now, ...verdict(what, now) } }
}

/** Cancel only this submission when an attempt ID is supplied, including a delayed launch. */
export const endProof = (server: Server, p: Project, commit: string, attemptId?: string) => run(server, `if [ "$SCOPED" = 1 ]; then
  mkdir -p "$HOME/ichor/proofs/after"
  touch "$HOME/ichor/proofs/after/$END.cancel"
fi
for i in 1 2 3 4 5; do
  pids=$(grep -z -l -F -x -- "PROOF_OF=$END" /proc/[0-9]*/environ 2>/dev/null | sed 's|/proc/||;s|/environ||') || true
  [ -n "$pids" ] || break
  kill -KILL $pids 2>/dev/null || true
  sleep 0.2
done`, { END: attemptId === undefined ? `${repoId(p.id)}:${commit}` : afterOwner(server, p, commit, attemptId),
  SCOPED: attemptId === undefined ? "0" : "1" }, "", 30_000).catch(() => undefined)

/** Whether two runs failed with the same words. Numbers such as times and ports may differ. */
export async function sameFault(a: ProofRun, b: ProofRun): Promise<boolean> {
  if (a.late || b.late) return !!a.late && !!b.late
  const text = async (run: ProofRun) => { const got = run.out ? await read(run.out).catch(() => undefined) : undefined; return got ? new TextDecoder().decode(got.bytes).split("\n\n").slice(1).join("\n\n") : "" }
  const words = async (run: ProofRun) => (failedLines(await text(run), 2_000) || run.last || "").replace(/\d+(?:\.\d+)?/g, "#").trim()
  const [x, y] = [await words(a), await words(b)]
  // A test that main does not have yet fails there too, but for another reason.
  return !!x && x === y && !/not found|no such file|no scenario/i.test(x)
}

/** Whether a run failed for want of time, or of the network. */
async function slowly(run: ProofRun): Promise<boolean> {
  const got = run.out ? await read(run.out).catch(() => undefined) : undefined
  return /time[d]?[ -]?out|too (?:long|slow)|took \d|\d ?ms\b|fps|ECONN|ENOTFOUND|could not read Username|rate limit/i.test(`${run.last ?? ""}\n${got ? failedLines(new TextDecoder().decode(got.bytes), 4_000) : ""}`)
}

/** Waits for a free workshop, or with `own` for a place to try again what failed on a rented machine. */
async function shopFor(p: Project, what: string, own = false): Promise<Shop | { wait: string; cause?: WaitCause; owner?: boolean }> {
  for (const end = Date.now() + timing.shopWaitMs; ;) {
    const shop = own ? takeAgain(p) : takeShop(p, what)
    if (shop) return shop
    const w = own ? { wait: WAIT_SHOP, cause: "room" as const } : shopWait(p)
    if (!/turn|measured/.test(w.wait) || Date.now() > end) return w
    await Bun.sleep(timing.shopMs)
  }
}

/**
 * Runs all `run` wants side by side in one workshop; picture and page wants come back with state `none`.
 * `bases` names the old code for each want, else `base` counts for all. Wants in `first` run before the others, and when one of them fails the others need not run.
 * `on` is a workshop that the caller already holds.
 */
export async function prove(
  p: Project,
  x: { guard?: BuildGuard; comparisons?: ReadonlyMap<string, ComparisonBuild>; afterAttempt?: AfterAttempt; resumed?: readonly Pick<Quest, "id" | "proofs">[]; freshChecks?: ReadonlySet<number>; freshRun?: string; quest?: string; repo?: string | WorkspaceRepo; commit: string; base?: string; bases?: (string | undefined)[]; wants: Prove[]; ids?: string[]; n?: number; first?: number[]; previous?: readonly Proof[]; on?: Server; /** A few seconds only: it waits for no workshop. */ light?: boolean; /** Longer than this many seconds no command holds up the quest: then it is not proven, and no fault. */ most?: number; /** Explicit limits for checks the Angel needs on a solo retry. */ fullMinutes?: ReadonlySet<string>; /** The version of the main branch. What fails there in the same way is no fault of this one. */ main?: string; /** Those of `wants` that show something new. They fail on the main branch by nature, so that excuses nothing. */ news?: number[]; /** What fails on a rented machine is tried again there, not on an own server. */ stay?: boolean; /** After delivery the first completed result counts, even if a retry would pass. */ noRetry?: boolean; onUpdate?: (proofs: Proof[]) => void },
): Promise<ProofWait | { proofs: Proof[] }> {
  const wants = x.wants ?? []
  const rTarget = repoTarget(p, x.repo)
  const taskN = { ...(x.n !== undefined ? { n: x.n } : {}), ...(rTarget.repo.primary ? {} : { repo: rTarget.repo.id }) }
  const attempt = x.afterAttempt
  const attemptKey = attempt && x.on && wants.length === 1 && afterKey(x.on, p, x.commit, wants[0]!, attempt)
  if (attempt && (!attemptKey || x.main || agentProof(p, wants[0]?.run) ||
      (wants[0]?.minutes !== undefined && attempt.limitSec > limitSeconds(wants[0])) ||
      (x.most !== undefined && attempt.limitSec > x.most)))
    return { wait: "Invalid post-release assignment.", cause: "room" }
  if (!wants.length) return { proofs: [] }

  const idOf = (i: number) => x.ids?.[i] || `P${i + 1}`
  const storedWhat = (w: Prove): Prove => (w.run !== undefined ? { ...w, run: hide(w.run) } : { ...w })

  const hasRuns = wants.some(w => typeof w.run === "string" && w.run.trim().length > 0)
  if (!hasRuns) {
    const proofs: Proof[] = wants.map((w, i) => ({ id: idOf(i), ...taskN, what: storedWhat(w), state: "none" }))
    x.onUpdate?.(proofs)
    return { proofs }
  }

  if (!validRef(x.commit)) {
    const proofs: Proof[] = wants.map((w, i) =>
      w.run ? { id: idOf(i), ...taskN, what: storedWhat(w), state: "bad", why: "Invalid commit reference." } : { id: idOf(i), ...taskN, what: storedWhat(w), state: "none" },
    )
    x.onUpdate?.(proofs)
    return { proofs }
  }

  const baseOf = (i: number) => { const b = x.bases ? x.bases[i] : x.base; return wants[i]!.run && wants[i]!.before && validRef(b) ? b : undefined }
  const qn = x.quest ? get("quest", x.quest)?.n : undefined
  const probes = wants.map(w => agentProof(p, w.run))
  const onlyAgents = wants.every((w, i) => !w.run?.trim() || probes[i])
  const label = qn ? `Quest ${qn}` : "proof"
  // An explicitly held workshop bypasses shopServers. Recheck the assignment
  // before preparing a checkout, including after a machine changed roles.
  if (x.on && (!worker(x.on) || !worker(get("server", x.on.id) ?? x.on))) {
    return { wait: "Tests need a worker. Beta is reserved for Gods and Angels.", cause: "room" }
  }
  const shop = onlyAgents ? await agentWorkshop(p, label, x.on)
    : x.on ? { server: x.on, leave: () => {} }
    : x.light ? lightShop(p) : await shopFor(p, label)
  if ("wait" in shop) return shop
  const server = shop.server
  let extra: Shop | undefined
  // `on` and `light` together: that server is chosen already, and it waits for nobody there.
  const job = x.light ? "light" : `${repoId(rTarget.id)}:${x.commit}`
  try {
    // Validate `files` paths up front and gather unique valid paths to resolve in `commit`.
    const pathErrors = new Map<number, string>()
    const cleanFilesByWant = new Map<number, string[]>()
    const uniqueFiles = new Set<string>()
    const trialFilters = new Set<string>()
    for (let i = 0; i < wants.length; i++) {
      const w = wants[i]!
      if (!w.run || !w.before) continue
      const filter = parseTrialFilter(w.run)
      if (filter) trialFilters.add(filter)
      const list: string[] = []
      for (const raw of w.files ?? []) {
        const chk = checkFilePath(raw)
        if (!chk.ok) { pathErrors.set(i, chk.why); break }
        list.push(chk.path)
        uniqueFiles.add(chk.path)
      }
      if (!pathErrors.has(i)) cleanFilesByWant.set(i, [...new Set(list)].sort())
    }

    const main = x.main && validRef(x.main) && x.main !== x.commit ? x.main : undefined
    const bases = [...new Set([...wants.map((_, i) => baseOf(i)), main].filter((b): b is string => !!b))]
    const trialFilterList = [...trialFilters]
    const prep = await prepRepo(server, p, x.commit, bases, [...uniqueFiles], trialFilterList, undefined, x.repo)
    if ("wait" in prep) return onlyAgents && prep.cause === "room" ? agentWait : prep
    if (attempt && prep.commitSha !== x.commit) return { wait: "The post-release checkout changed.", cause: "git" }
    const comparisonMain = main ? prep.baseShas.get(main) : x.main === x.commit ? prep.commitSha : undefined
    if (x.main && !sameGitObjectFormat(prep.commitSha, comparisonMain)) {
      return { wait: "Waiting for the verified main commit for this comparison.", cause: "git" }
    }

    // A mixed batch keeps its ordinary workshop. Acquire at most one other
    // reservation, and only if the live check actually reaches its turn.
    const prepareAgent = async () => {
      const selected = await agentWorkshop(p, label, server)
      if ("wait" in selected) return selected
      if (selected.server.id === server.id) return { server }
      extra = selected
      const ready = await prepRepo(selected.server, p, x.commit, bases, [...uniqueFiles], trialFilterList)
      if ("wait" in ready) return ready.cause === "room" ? agentWait : ready
      return { server: selected.server }
    }
    let agent: ReturnType<typeof prepareAgent> | undefined

    const live: Proof[] = wants.map((w, i) => ({
      id: idOf(i),
      ...taskN,
      what: storedWhat(w),
      state: w.run?.trim() ? "runs" : "none",
    }))
    x.onUpdate?.([...live])
    const publish = (i: number, proof: Proof) => {
      live[i] = proof
      x.onUpdate?.([...live])
    }

    type RetrySpec = {
      index: number
      id: string
      what: Prove
      before?: ProofRun
      spec: RunSpec
    }
    type EntryResult = { proof: Proof; retry?: RetrySpec } | ProofWait
    const extended = (w: Prove) => !!w.run && !!w.minutes && !!x.fullMinutes?.has(w.run)
    const cutoff = (w: Prove) => extended(w) ? Infinity : x.most ?? Infinity
    const bounded = (w: Prove) => cutoff(w) <= limitSeconds(w)
    const tooLong = (w: Prove, ...runs: (ProofRun | undefined)[]) => bounded(w) && runs.some(o => o?.late)
    // A workshop cutoff cannot establish that the old code fails, even if a retry now passes.
    const assess = (what: Prove, now: ProofRun, before?: ProofRun) =>
      !nowFailed(what, now) && tooLong(what, before)
        ? { state: "none" as const, why: "Not proven: the workshop stopped the check on the code from before." }
        : verdict(what, now, before)
    const long = (i: number, what: Prove, now: ProofRun, before?: ProofRun): EntryResult => {
      const mins = Math.max(1, Math.round(x.most! / 60)), proof: Proof = { id: idOf(i), ...taskN, what, state: "none", now, ...(before && { before }), why: `Not proven: it takes longer than ${mins} ${mins === 1 ? "minute" : "minutes"}, and that holds up no quest.` }
      publish(i, proof)
      return { proof }
    }
    const one = async (w: Prove, i: number): Promise<EntryResult> => {
        const id = idOf(i)
        const what = storedWhat(w)
        if (!w.run || !w.run.trim()) {
          const proof: Proof = { id, ...taskN, what, state: "none" }
          return { proof }
        }
        const cmd = w.run
        const lim = attempt?.limitSec ?? Math.min(cutoff(w), limitSeconds(w))
        const expectedExit = w.exit ?? 0
        const pathErr = pathErrors.get(i)
        if (pathErr) {
          const prepBase = baseOf(i)
          const actualBase = prepBase ? (prep.baseShas.get(prepBase) ?? prepBase) : ""
          const baseTree = prepBase ? (prep.baseTrees.get(prepBase) ?? "") : ""
          const beforeErr = await makeErrorRun(
            p,
            server.id,
            {
              role: "before",
              key: sha256(JSON.stringify(["before", p.id, baseTree, (w.files ?? []).map(f => [f, "invalid"]), cmd, lim])),
              checkout: actualBase,
              requested: prepBase ?? "",
              tree: baseTree,
              newCommit: prep.commitSha,
              files: [],
              fileManifest: (w.files ?? []).map(path => ({ path })),
              cmd,
              limitSec: lim,
              expectedExit,
            },
            pathErr,
          )
          const proof: Proof = { id, ...taskN, what, state: "bad", before: beforeErr, why: pathErr }
          publish(i, proof)
          return { proof }
        }

        const probe = probes[i]
        const target = probe && !onlyAgents ? await (agent ??= prepareAgent()) : { server }
        if ("wait" in target) return target
        const recheck = !!attempt || x.freshChecks?.has(i) || x.freshRun === cmd
        const check = (spec: RunSpec) => {
          const guarded = x.guard ? { ...spec, guard: x.guard } : spec
          // A revised review bypasses all ordinary caches. Only its own
          // completed sibling may resume after checking this new checkout.
          if (recheck && !attempt && x.quest && x.guard?.current() && x.guard.revisedProofs?.length) {
            const prior = x.guard.revisedProofs.find(pr => {
              const r = pr[spec.role]
              return r && !target.server.rented && r.server === target.server.id && r.key === spec.key &&
                r.requested === spec.requested && r.commit === spec.checkout &&
                r.comparisonMain === spec.comparisonMain && (spec.role === "before" ? r.from === spec.newCommit : r.code === expectedExit) &&
                canReuseCachedRun(r, { role: spec.role, tree: spec.tree, files: spec.fileManifest, expectedExit })
            })
            if (prior) return Promise.resolve<RunResult>({ run: cloneProofRun(prior[spec.role]!, {
              reused: true, cache: "store", cacheFrom: `quest:${x.quest}:${prior.id}`,
            }) })
          }
          return recheck ? executeRun(target.server, p, guarded, job, true, false, x.repo)
            : runOrReuse(target.server, p, guarded, job, x.resumed, x.repo)
        }
        const nowKey = executionKey(["now", rTarget.id, prep.commitTree], cmd, limitSeconds(w), comparisonKey(p, prep.commitSha, comparisonMain, x.repo))
        const comparisonBuild = x.comparisons?.get(cmd)
        const nowSpec: RunSpec = {
          role: "now", comparisonBuild,
          // A fresh retry still belongs to this quest and must respect an active key lock.
          guard: x.guard && { current: x.guard.current, resume: x.guard.resume },
          comparisonMain,
          key: attemptKey || nowKey,
          afterAttempt: attempt,
          checkout: prep.commitSha,
          requested: x.commit,
          tree: prep.commitTree,
          newCommit: prep.commitSha,
          files: [],
          fileManifest: [],
          cmd,
          limitSec: lim,
          expectedExit,
          bounded: bounded(w),
        }

        if (w.before && x.bases?.[i] === "") {
          const result = await check(nowSpec)
          if ("wait" in result) return result
          const proof: Proof = { id, ...taskN, what, state: "bad", ...("run" in result && { now: result.run }),
            why: "bad" in result ? result.bad : "Not proven: no verified version from before this change was found." }
          publish(i, proof)
          return { proof }
        }

        if (w.before) {
          const prepBase = baseOf(i), baseTree = prepBase && prep.baseTrees.get(prepBase)
          if (!prepBase || !baseTree) {
            const err = "No base commit was given for the code from before."
            const beforeErr = await makeErrorRun(
              p,
              server.id,
              {
                role: "before",
                key: sha256(JSON.stringify(["before", p.id, "", [], cmd, lim])),
                checkout: prepBase ?? "",
                requested: prepBase ?? "",
                tree: "",
                newCommit: prep.commitSha,
                files: [],
                fileManifest: [],
                cmd,
                limitSec: lim,
                expectedExit,
              },
              err,
            )
            const proof: Proof = { id, ...taskN, what, state: "bad", before: beforeErr, why: err }
            publish(i, proof)
            return { proof }
          }
          const actualBase = prep.baseShas.get(prepBase) ?? prepBase
          const files = resolveBeforeFiles(cmd, cleanFilesByWant.get(i) ?? [], prep.trials)
          const blobOf = (f: string) => prep.files.get(f) ?? prep.trials?.blobs.get(f)
          const missing = files.find(f => !blobOf(f))
          if (missing) {
            const err = `File "${missing}" is not in the new commit.`
            const manifest: ProofFile[] = files.map(f => {
              const blob = blobOf(f)
              return blob ? { path: f, blob } : { path: f }
            })
            const beforeErr = await makeErrorRun(
              p,
              server.id,
              {
                role: "before",
                key: sha256(JSON.stringify(["before", p.id, baseTree, files.map(f => [f, blobOf(f) ?? "missing"]), cmd, lim])),
                checkout: actualBase,
                requested: prepBase,
                tree: baseTree,
                newCommit: prep.commitSha,
                files,
                fileManifest: manifest,
                cmd,
                limitSec: lim,
                expectedExit,
              },
              err,
            )
            const proof: Proof = { id, ...taskN, what, state: "bad", before: beforeErr, why: err }
            publish(i, proof)
            return { proof }
          }
          const { files: _oldFiles, ...whatNoFiles } = what
          const resolvedWhat: Prove = files.length ? { ...whatNoFiles, files } : whatNoFiles
          const fileEntries = files.map(f => [f, blobOf(f)!] as const)
          const fileManifest: ProofFile[] = fileEntries.map(([path, blob]) => ({ path, blob }))
          // Earlier store and server entries may hide a trial timeout behind its summary.
          const beforeKey = executionKey(["before-v2", rTarget.id, baseTree, fileEntries], cmd, lim, comparisonKey(p, actualBase, comparisonMain, x.repo))
          const beforeSpec: RunSpec = {
            role: "before", comparisonBuild,
            comparisonMain,
            key: beforeKey,
            checkout: actualBase,
            requested: prepBase,
            tree: baseTree,
            newCommit: prep.commitSha,
            files,
            fileManifest,
            cmd,
            limitSec: lim,
            expectedExit,
          }

          const [nowRes, beforeRes] = await Promise.all([
            check(nowSpec),
            check(beforeSpec),
          ])
          // A lost connection on one side need not discard the other side.
          // This is progress only. The verdict still needs both results.
          if ("wait" in nowRes || "wait" in beforeRes) {
            publish(i, { id, ...taskN, what: resolvedWhat, state: "runs",
              ...("run" in nowRes && !nowRes.failure && { now: nowRes.run }),
              ...("run" in beforeRes && !beforeRes.failure && { before: beforeRes.run }) })
          }
          if ("wait" in nowRes) return nowRes
          if ("wait" in beforeRes) return beforeRes
          if ("bad" in nowRes) {
            const proof: Proof = { id, ...taskN, what: resolvedWhat, state: "bad", ...("run" in beforeRes ? { before: beforeRes.run } : {}), why: nowRes.bad }
            publish(i, proof)
            return { proof }
          }
          if ("bad" in beforeRes) {
            const proof: Proof = { id, ...taskN, what: resolvedWhat, state: "bad", now: nowRes.run, why: beforeRes.bad }
            publish(i, proof)
            return { proof }
          }

          if (!probe && tooLong(w, nowRes.run)) return long(i, resolvedWhat, nowRes.run, beforeRes.run)
          const v = nowRes.failure ? { state: "bad" as const, why: nowRes.failure } : assess(resolvedWhat, nowRes.run, beforeRes.run)
          const proof: Proof = {
            id,
            ...taskN,
            what: resolvedWhat,
            state: v.state,
            now: nowRes.run,
            before: beforeRes.run,
            ...(v.why ? { why: v.why } : {}),
          }
          if (!recheck && !x.noRetry && !probe && nowFailed(resolvedWhat, nowRes.run) && !nowRes.run.error) {
            return { proof, retry: { index: i, id, what: resolvedWhat, before: beforeRes.run, spec: nowSpec } }
          }
          publish(i, proof)
          return { proof }
        }

        const nowRes = await check(nowSpec)
        if ("wait" in nowRes) return nowRes
        if ("bad" in nowRes) {
          const proof: Proof = { id, ...taskN, what, state: "bad", why: nowRes.bad }
          publish(i, proof)
          return { proof }
        }

        if (!probe && tooLong(w, nowRes.run)) return long(i, what, nowRes.run)
        const v = nowRes.failure ? { state: "bad" as const, why: nowRes.failure } : verdict(what, nowRes.run)
        const proof: Proof = {
          id,
          ...taskN,
          what,
          state: v.state,
          now: nowRes.run,
          ...(v.why ? { why: v.why } : {}),
        }
        if (!recheck && !x.noRetry && !probe && nowFailed(what, nowRes.run) && !nowRes.run.error) {
          return { proof, retry: { index: i, id, what, spec: nowSpec } }
        }
        publish(i, proof)
        return { proof }
    }

    const proofs: Proof[] = wants.map((w, i): Proof => ({ id: idOf(i), ...taskN, what: storedWhat(w), state: w.run?.trim() ? "waits" : "none" }))
    const first = new Set((x.first ?? []).filter(i => !!wants[i]?.run?.trim()))
    const rest = wants.map((_, i) => i).filter(i => !first.has(i))
    if (!x.light && !probes.some(Boolean)) orderProofs(p.id, wants, rest, perServer(server.id), x.previous)
    // What failed the last time runs before the rest: while it still fails, the others say nothing new.
    for (const part of first.size ? [[...first], rest] : [rest]) {
    const results: EntryResult[] = await Promise.all(part.map(i => one(wants[i]!, i)))
    const waited = results.find(r => "wait" in r)
    if (waited) return waited

    results.forEach((r, k) => { proofs[part[k]!] = (r as { proof: Proof }).proof })
    let retries = results
      .map(r => (r as { proof: Proof; retry?: RetrySpec }).retry)
      .filter((r): r is RetrySpec => !!r)

    // A failing proof gets one more fresh try without locking other work off the server.
    // A rented machine is not quite like our servers (its fonts, its speed). Most of what fails there is only unsteady, so it is tried
    // again there at once. What fails twice counts only when an own server says the same.
    const slow = (r: RetrySpec) => (proofs[r.index]?.now?.ms ?? 0) > SLOW_MS
    // From the image it has the same tools as our servers. So the same words twice are a fault of the work, and no own server has to say it
    // again: on 26 December most of what failed waited minutes for that, and the machine stood idle. What was only too slow is still asked.
    const alike = !!server.rented?.from && server.rented.from !== "agent37-base"
    // An own server can confirm rented-machine failures unless the caller asked to stay on this machine or no own server is available.
    const canConfirmOwn = !!server.rented && !x.stay && all("server").some(s => s.on && !s.rented && takes(p, s))
    // On another one what ran for long is not run a second time: with four slow trials that failed, one test took half an hour (quest 14).
    // A matching image does not imply matching memory. Q36 spent 23 minutes
    // compiling before csc was killed. Confirm a slow Angel retry elsewhere.
    // A recovered failure on a rental already consumed a whole shared build.
    // Confirm it on a free owned compiler when one can start without waiting.
    const prior = retries.length === 1 && x.guard?.attempt?.server === server.id && x.guard.resume
      ? proofs[retries[0]!.index]?.now : undefined
    const spare = canConfirmOwn && prior?.code === 1 && prior.cache === "server" && x.guard?.current()
      ? takeAgain(p, s => buildSlots(s) > 0) : undefined
    const onOwn = spare ? retries : canConfirmOwn ? retries.filter(r => slow(r) && (!alike || extended(r.what))) : []
    // A matching rental would only compile the same tracked source errors again.
    // Everything less certain, and what an own server has to confirm, keeps its retry.
    const certain = x.guard?.sourceFailure?.certain
    if (server.rented && alike && !spare && certain) retries = retries.filter(r => {
      const proof = proofs[r.index]!
      if (onOwn.includes(r) || !proof.now || proof.now.server !== server.id || !certain(proof.now)) return true
      console.info("Kept rental compiler failure", server.id, proof.now.commit.slice(0, 10), "ms", proof.now.ms)
      publish(r.index, proof)
      return false
    })
    const asksMain = (r: RetrySpec, tree: string | undefined) => !!main && !!tree && !r.what.before && !x.news?.includes(r.index)
    const onMain = (at: Server, tree: string, r: RetrySpec, beside: boolean) => {
      const mainSha = prep.baseShas.get(main!) ?? main!
      return executeRun(at, p, {
        ...r.spec,
        role: "now",
        key: executionKey(["now", rTarget.id, tree], r.spec.cmd, r.spec.limitSec, comparisonKey(p, mainSha, r.spec.comparisonMain, x.repo)),
        checkout: mainSha,
        requested: main!,
        tree,
        newCommit: mainSha,
        files: [],
        fileManifest: [],
      }, job, false, beside, x.repo)
    }
    /** On a full server a page test failed on main too, and a finished quest was sent out of its train for it (quest 42, 25 December 2026). */
    const alsoOnMain = async (r: RetrySpec, run_: ProofRun, there: Promise<RunResult>) => {
      const got = await there
      if (!("run" in got) || !nowFailed(r.what, got.run) || !await sameFault(run_, got.run)) return false
      proofs[r.index] = { id: r.id, ...taskN, what: r.what, state: "none", now: run_, why: "Not proven: it fails in the same way on the main branch, so it is no fault of this quest." }
      publish(r.index, proofs[r.index]!)
      return true
    }
    if (canConfirmOwn && retries.length > onOwn.length) {
      const tree = main && prep.baseTrees.get(main)
      const tried = await Promise.all(retries.filter(r => !onOwn.includes(r)).map(async r => {
        const there = alike && slow(r) && asksMain(r, tree) ? onMain(server, tree!, r, false) : undefined
        return { r, first: proofs[r.index]?.now, there, x: await executeRun(server, p, r.spec, job, true, false, x.repo) }
      }))
      const sure = new Set<RetrySpec>()
      for (const { r, first, there, x: res } of tried) {
        if (!("run" in res)) continue
        if (nowFailed(r.what, res.run)) {
          if (!alike || !first || res.run.late || !await sameFault(first, res.run) || await slowly(res.run)) continue
          sure.add(r)
          if (asksMain(r, tree) && await alsoOnMain(r, res.run, there ?? onMain(server, tree!, r, false))) continue
        }
        const v = assess(r.what, res.run, r.before)
        proofs[r.index] = { id: r.id, ...taskN, what: r.what, state: v.state, now: res.run, ...(r.before ? { before: r.before } : {}), ...(v.why ? { why: v.why } : {}) }
        publish(r.index, proofs[r.index]!)
      }
      retries = [...tried.filter(({ r, x: res }) => !sure.has(r) && (!("run" in res) || nowFailed(r.what, res.run))).map(({ r }) => r), ...onOwn]
    }
    if (retries.length) {
    const judged = canConfirmOwn
    // An own server may be busy for long. Until it has an answer the place here is free for other tests.
    const finish = async (): Promise<{ wait: string; cause?: WaitCause } | undefined> => {
    const again = spare ?? (judged ? await shopFor(p, qn ? `Quest ${qn}, once more` : "proof, once more", true) : undefined)
    if (again && "wait" in again) return again
    const second = again?.server ?? server
    try {
    let mainTree = main && prep.baseTrees.get(main)
    if (again) {
      const ready = await prepRepo(second, p, x.commit, main ? [main] : [], [], [], undefined, x.repo)
      if ("wait" in ready) return ready
      mainTree = main && ready.baseTrees.get(main)
    }
    const once = async (r: RetrySpec, earlyMain: boolean): Promise<{ wait: string; cause?: WaitCause } | undefined> => {
      const asks = asksMain(r, mainTree), early = asks && earlyMain ? onMain(second, mainTree!, r, !!again) : undefined
      const retryRes = await executeRun(second, p, r.spec, job, true, !!again, x.repo)
      if ("wait" in retryRes) return retryRes
      if ("bad" in retryRes) {
        const proof: Proof = {
          id: r.id,
          ...taskN,
          what: r.what,
          state: "bad",
          ...(r.before ? { before: r.before } : {}),
          why: retryRes.bad,
        }
        proofs[r.index] = proof
        publish(r.index, proof)
        return
      }
      if (tooLong(r.what, retryRes.run)) { proofs[r.index] = (long(r.index, r.what, retryRes.run, r.before) as { proof: Proof }).proof; return }
      if (asks && nowFailed(r.what, retryRes.run) && await alsoOnMain(r, retryRes.run, early ?? onMain(second, mainTree!, r, !!again))) return
      const v = assess(r.what, retryRes.run, r.before)
      const proof: Proof = {
        id: r.id,
        ...taskN,
        what: r.what,
        state: v.state,
        now: retryRes.run,
        ...(r.before ? { before: r.before } : {}),
        ...(v.why ? { why: v.why } : {}),
      }
      proofs[r.index] = proof
      publish(r.index, proof)
    }
    // Keep ordinary retries serial, but let slow retries use the remaining command slots.
    const many = retries.filter(slow), few = retries.filter(r => !slow(r))
    const ordinary = async () => {
      for (const r of few) {
        const held = await once(r, false)
        if (held) return held
      }
    }
    const [held, longer] = await Promise.all([
      ordinary(),
      Promise.all(many.map(r => once(r, true))),
    ])
    return held ?? longer.find(result => result !== undefined)
    } finally { again?.leave() }
    }
    const held = judged ? await elsewhere(server.id, finish) : await finish()
    if (held) return held
    }
    if (part.some(i => proofs[i]!.state === "bad")) break
    }

    return { proofs }
  } finally {
    extra?.leave()
    if (!onlyAgents || server.id !== x.on?.id) shop.leave()
  }
}

/** Formats command, exit code, provenance and separately labelled sanitized old/new output for sending back to an agent. */
export const proofText = (proof: Proof, most = 3_000) => formatProofText(proof, most, read)

// --- Parsing, validation, merging and prompt formatting of proofs ---

const PROOF_MAX = 6

function cleanStr(x: unknown, max: number): string {
  if (typeof x !== "string") return ""
  return hide(x.trim().slice(0, max * 2)).trim().slice(0, max)
}

function parseProveEntry(raw: unknown): { ok: true; entry: Prove } | { ok: false; why?: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false }
  const r = raw as Record<string, unknown>
  if (tooLongCommand(r.run)) return { ok: false, why: proofCommandLimit }
  const runCmd = typeof r.run === "string" ? hide(r.run.trim()).trim() : ""
  if (tooLongCommand(runCmd)) return { ok: false, why: proofCommandLimit }
  const picture = cleanStr(r.picture, 300)
  const page = cleanStr(r.page, 500)
  const kinds = Number(!!runCmd) + Number(!!picture) + Number(!!page)
  if (kinds !== 1) return { ok: false }
  const why = cleanStr(r.why, 400)
  const entry: Prove = {}
  if (runCmd) {
    entry.run = runCmd
    if (typeof r.exit === "number" && Number.isInteger(r.exit) && r.exit >= 0 && r.exit <= 255 && r.exit !== 0) {
      entry.exit = r.exit
    }
    if (typeof r.minutes === "number" && Number.isFinite(r.minutes) && r.minutes > 0) {
      entry.minutes = Math.min(30, r.minutes)
    }
    if (r.before === true) {
      entry.before = true
      if (Array.isArray(r.files)) {
        const files = r.files.slice(0, 40).map(f => cleanStr(f, 200)).filter(Boolean)
        if (files.length) entry.files = files
      }
    }
  } else if (picture) {
    entry.picture = picture
  } else {
    entry.page = page
  }
  if (why) entry.why = why
  const repo = cleanStr(r.repo, 80)
  if (repo) entry.repo = repo
  return { ok: true, entry }
}

/** Reads at most 6 proof entries through clean(), clamping minutes to 30 and keeping valid entries. */
export function readProve(raw: unknown, max = PROOF_MAX): Prove[] {
  if (!Array.isArray(raw)) return []
  const out: Prove[] = []
  for (const item of raw.slice(0, max)) {
    const parsed = parseProveEntry(item)
    if (parsed.ok) out.push(parsed.entry)
  }
  return out
}

// Only omit whole, literal arguments of a plain search. Keep separators inside quotes inert.
function withoutSearchLiterals(cmd: string): string {
  if (/[\\`]|\$\(/.test(cmd) || cmd.replace(/['"]/g, "").includes("--pre")) return cmd
  const search = /^[ \t]*(?:[ef]?grep|rg|git[ \t]+grep)[ \t]/
  let plain = search.test(cmd)
  let uncertain = false
  const checked = cmd.replace(/'[^']*'|"[^"]*"|&&|\|\||[;|\n]|['"&#<>]/g, (part: string, at: number) => {
    if (/^(?:&&|\|\||[;|\n])$/.test(part)) {
      plain = search.test(cmd.slice(at + part.length))
    } else if (part.length < 2) {
      uncertain = true
    } else if (plain && !part.includes("$") && /[ \t]/.test(cmd.charAt(at - 1))
      && /^(?:[ \t;|\n]|&&|$)/.test(cmd.slice(at + part.length))) {
      return "''"
    }
    return part
  })
  // Keep the original checks if another argument could affect HOME, even inside quotes.
  return uncertain || /\b(?:HOME|env|unset)\b/.test(checked) ? cmd : checked
}

/** True when a shell command assigns, appends to, unsets, or clears HOME (which breaks mise shims such as bun). */
export function changesHome(cmd: string): boolean {
  if (!cmd) return false
  const raw = withoutSearchLiterals(cmd)
  const plain = raw.replace(/'([^\s'";|&()`\n]*)'|"([^\s'";|&()`\n$]*)"/g, "$1$2")
  // HOME=... or HOME+=... (excluding == comparisons and variables ending in HOME like ICHOR_HOME=)
  if (/(?:^|[\s;|&(`'"\n])HOME(?:\+=|=(?!=))/.test(raw) || /(?:^|[\s;|&(`'"\n])HOME(?:\+=|=(?!=))/.test(plain)) return true
  // unset ... HOME
  if (/(?:^|[\s;|&(`'"\n])unset\s+(?:(?:-[a-zA-Z]+|--)\s+)*(?:[A-Za-z_][A-Za-z0-9_]*\s+)*HOME(?=$|[\s;|&)'"`\n])/.test(plain)) return true
  // env [opts] -u HOME / --unset=HOME / --unset HOME / - / -i / --ignore-environment / attached -S / --split-string=
  if (/(?:^|[\s;|&(`'"\n])env\s+(?:(?:(?:-u|--unset|-C|-S)\s+(?:'[^']*'|"[^"]*"|\S+)|-[a-zA-Z]+|--[a-zA-Z-]+(?:=\S+)?)\s+)*(?:(?:-u\s*|--unset(?:=|\s+))HOME|(?:-S|--split-string=)(?:HOME(?:\+=|=(?!=))\S*|-|-[a-zA-Z]*i|--ignore-environment|-u\s*HOME|--unset(?:=|\s+)HOME)|-|-[a-zA-Z]*i|--ignore-environment)(?=$|[\s;|&)'"`\n])/.test(plain)) return true
  return false
}

/** Validates proof entries (and optional plan test commands) in a raw Leader plan. Returns one complaint line per problem. */
export function planProofProblems(rawTasks: unknown, maxTasks = 20, rawTests?: unknown): string[] {
  const problems: string[] = []
  const validTasks = Array.isArray(rawTasks)
    ? rawTasks.slice(0, maxTasks).flatMap((t, i) => {
      if (!t || typeof t !== "object" || Array.isArray(t)) return []
      const rec = t as Record<string, unknown>
      if (!cleanStr(rec.title, 120) || !cleanStr(rec.brief, 50_000)) return []
      const rawN = Number(rec.n)
      const num = Number.isInteger(rawN) && rawN > 0 ? rawN : i + 1
      const role = (["scout", "builder", "tester"] as const).find(r => r === rec.role) ?? "builder"
      return [{ rec, num, role }]
    })
    : []

  for (const { rec, num, role } of validTasks) {
    const rawProof = Array.isArray(rec.proof) ? rec.proof : []
    if (role === "scout") {
      for (let j = 0; j < Math.min(rawProof.length, PROOF_MAX); j++) {
        const parsed = parseProveEntry(rawProof[j])
        if (!parsed.ok) {
          problems.push(`task ${num}, proof ${j + 1}: ${parsed.why ?? "must have exactly one of run, picture, or page"}`)
        } else if (parsed.entry.run && changesHome(parsed.entry.run)) {
          problems.push(`task ${num}, proof ${j + 1}: must not change HOME (then mise does not find bun)`)
        }
      }
      continue
    }
    if (!rawProof.length) {
      problems.push(`task ${num}: has no proof`)
      continue
    }
    if (rawProof.length > PROOF_MAX) {
      problems.push(`task ${num}: ${rawProof.length} proof entries, at most ${PROOF_MAX}`)
    }
    const good: Prove[] = []
    for (let j = 0; j < Math.min(rawProof.length, PROOF_MAX); j++) {
      const parsed = parseProveEntry(rawProof[j])
      if (!parsed.ok) {
        problems.push(`task ${num}, proof ${j + 1}: ${parsed.why ?? "must have exactly one of run, picture, or page"}`)
      } else {
        if (parsed.entry.run && changesHome(parsed.entry.run)) {
          problems.push(`task ${num}, proof ${j + 1}: must not change HOME (then mise does not find bun)`)
        }
        good.push(parsed.entry)
      }
    }
    if (!good.length) continue
    if (role === "tester") {
      if (!good.some(e => !!e.run)) {
        problems.push(`task ${num}: tester needs a proof command (run)`)
      }
    } else if (!good.some(e => !!e.run) && !good.some(e => !!e.why)) {
      // A command without a word about it is good enough: asking the Leader again for that cost minutes.
      problems.push(`task ${num}: builder proof needs a command, or why with a picture or page`)
    }
  }

  if (Array.isArray(rawTests)) {
    for (let i = 0; i < Math.min(rawTests.length, 40); i++) {
      const item = rawTests[i]
      if (typeof item === "string" && changesHome(item)) {
        problems.push(`tests[${i + 1}]: must not change HOME (then mise does not find bun)`)
      }
    }
  }
  return problems
}

/** True when a self-made task's agent-supplied proof meets the rule (before: true command, or why with picture/page). */
export function hasRequiredTaskProof(entries: readonly Prove[]): boolean {
  return entries.some(e => (!!e.run && e.before === true) || (!!e.why && (!!e.picture || !!e.page)))
}

/** Splits the proofs of a part: what runs now, and what a later part or the whole quest runs anyway. A test that must fail on the old code always runs now. */
export function splitProve(wants: readonly Prove[], laterParts: readonly Pick<Task, "prove">[] = []): { now: Prove[]; later: Prove[] } {
  const ahead = new Set(laterParts.flatMap(t => t.prove ?? []).filter(w => w.run).map(w => proveKey(w)))
  const now: Prove[] = [], later: Prove[] = []
  for (const w of wants) (w.run && !w.before && (checksAll(w.run) || ahead.has(proveKey(w))) ? later : now).push(w)
  return { now, later }
}

/** Short bullet list of planned proofs to show a builder/tester what Ichor will run. */
export function formatProveList(wants?: readonly Prove[]): string {
  if (!wants?.length) return ""
  return wants.map(w => {
    if (w.run) {
      const cmd = hide(w.run).replace(/\s+/g, " ").trim()
      const meta = [
        w.before ? `before: true${w.files?.length ? ` (${w.files.join(", ")})` : ""}` : "",
        w.exit !== undefined && w.exit !== 0 ? `exit ${w.exit}` : "",
        w.minutes ? `${w.minutes}m` : "",
      ].filter(Boolean).join(", ")
      return `- \`${cmd}\`${meta ? ` [${meta}]` : ""}`
    }
    if (w.picture) return `- Picture: ${w.picture}${w.why ? ` (${w.why})` : ""}`
    return `- Page: ${w.page}${w.why ? ` (${w.why})` : ""}`
  }).join("\n")
}

/** Formats proofs made by Ichor for the Judge or helper check (at most `maxEach` chars per proof). */
export const formatProofs = (proofs?: readonly Proof[], maxEach = 600) => formatProofsList(proofs, maxEach, read)
