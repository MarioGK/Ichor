/**
 * Pure slowness and silent-end checks, plus signs of life for an open run.
 * Knows what is usual in a workspace from its own history, when a step is over its limit,
 * when an agent ended twice in a row without a result, and whether a slow agent is still alive.
 */
import { replacedByClock } from "./clock.ts"
import { inferCause } from "./history.ts"
import { run, type Ran } from "./servers.ts"
import { OWNER_ENDED_TWICE, OWNER_SLOW_FIXED, OWNER_SLOW_USUAL, ownerSlowLine } from "./slow-words.ts"
import { openWait } from "./status.ts"
import { get } from "./store.ts"
import { look, type Look } from "./t3.ts"
import type { Happened, Project, Proof, Quest, QuestState, Run, Server, Task } from "./types.ts"

const MIN = 60_000

export type SlowKind = "plan" | "build" | "repair" | "check" | "judge" | "prepare"

/** Timings and limits for noticing slow or silently ending work; replaceable in trials. */
export const slowTiming = {
  factor: 3,
  leastMs: 10 * MIN,
  fixedMs: {
    plan: 10 * MIN,
    build: 20 * MIN,
    repair: 20 * MIN,
    check: 20 * MIN,
    judge: 14 * MIN,
    prepare: 20 * MIN,
  } as Record<SlowKind, number>,
  scoutMs: 90 * MIN,
  minSamples: 5,
  maxSamples: 30,
  lookMs: 60_000,
  cacheMs: 10 * MIN,
  quietMs: 20 * MIN,
  holdMs: 10 * MIN,
  lifeTimeoutMs: 10_000,
  /** A step that goes on is looked at again after this, then after twice as long each time. */
  relookMs: 30 * MIN,
  /** The same for a step that nobody could look at. */
  missedLookMs: 10 * MIN,
  relookMaxMs: 240 * MIN,
  /** An unreadable worker is read again after this, twice as long each time, up to unreadMaxMs. */
  unreadMs: MIN,
  unreadMaxMs: 10 * MIN,
  stopRetryMs: 10 * MIN,
}

export type UsualSample = {
  median: number
  count: number
}

export type StepLimit = {
  ms: number
  fromHistory: boolean
  usual?: number
  count?: number
}

export type UsualLookup =
  | ((kind: SlowKind) => UsualSample | undefined)
  | Partial<Record<SlowKind, UsualSample | undefined>>

export type SlowStep = {
  kind: SlowKind
  n?: number
  thread?: string
  server?: string
  since: number
  limit: number
  fromHistory: boolean
  usual?: number
  count?: number
  key: string
}

export type EndedStep = "leader" | "judge" | "task" | "check"
export type SilentCause = "answer" | "server"

export type EndedTwiceCase = {
  step: EndedStep
  n?: number
  reasons: [string, string]
  causes: [SilentCause, SilentCause]
  at: number
  key: string
}

export type Life = {
  state: Look["state"]
  threadAt?: number
  commitAt?: number
  fileAt?: number
  file?: string
}

export type QuietState = "alive" | "quiet" | "unknown"

export { OWNER_ENDED_TWICE, OWNER_SLOW_FIXED, OWNER_SLOW_USUAL, ownerSlowLine }

const OPEN_STATES: ReadonlySet<QuestState> = new Set(["posted", "planning", "working", "judging", "pushing"])
const VERDICT_STATES: ReadonlySet<QuestState> = new Set(["delivered", "push?", "pushing", "going"])
const EXCLUDED_WAIT_CAUSES = new Set(["room", "quest", "owner", "limit"])
const PLAN_ANSWERED = /^(The plan was too long|The plan had no usable proof|The plan needs changes)/

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

function chronological(events?: readonly Happened[]): Happened[] {
  if (!events?.length) return []
  return events
    .map((e, i) => ({ e, i }))
    .sort((a, b) => a.e.at - b.e.at || a.i - b.i)
    .map(x => x.e)
}

function lastEvent(q: Quest): Happened | undefined {
  const ev = q.events
  if (!ev?.length) return undefined
  let best = ev[0]!
  for (let i = 1; i < ev.length; i++) if (ev[i]!.at >= best.at) best = ev[i]!
  return best
}

function runDuration(r?: Run): { at: number; ms: number } | undefined {
  if (!r || r.ended === undefined) return undefined
  const ms = r.ended - r.started
  if (!Number.isFinite(ms) || ms < 0) return undefined
  return { at: r.ended, ms }
}

function hasTaskAgain(q: Quest, n: number): boolean {
  return (q.events ?? []).some(e => e.what === "again" && e.n === n && e.who !== "leader" && e.who !== "judge")
}

function proofActive(proofs?: readonly Proof[]): boolean {
  return proofs?.some(p => p.state === "waits" || p.state === "runs") ?? false
}

/**
 * Median of real running times in this workspace (newest 30 runs that ended with a result).
 * Returns undefined when fewer than slowTiming.minSamples samples exist.
 */
export function usualOf(
  kind: SlowKind,
  project: string,
  quests: readonly Quest[],
  tasks: readonly Task[],
): UsualSample | undefined {
  const projectQuests = quests.filter(q => q.project === project)
  const questById = new Map(projectQuests.map(q => [q.id, q]))
  const samples: { at: number; ms: number }[] = []

  if (kind === "plan") {
    for (const q of projectQuests) {
      const taken = !!q.plan || (q.events ?? []).some(e => e.what === "planned")
      if (!taken) continue
      const d = runDuration(q.leader)
      if (d) samples.push(d)
    }
  } else if (kind === "build" || kind === "repair") {
    for (const t of tasks) {
      const q = questById.get(t.quest)
      if (!q || t.state !== "done") continue
      if (kind === "repair" ? t.role !== "repair" : t.role === "repair") continue
      if (hasTaskAgain(q, t.n)) continue
      const d = runDuration(t.run)
      if (d) samples.push(d)
    }
  } else if (kind === "check") {
    for (const t of tasks) {
      if (!questById.has(t.quest)) continue
      if (t.checked?.startsWith("Nobody else checked it")) continue
      const d = runDuration(t.check)
      if (d) samples.push(d)
    }
  } else if (kind === "judge") {
    for (const q of projectQuests) {
      const hadVerdict = VERDICT_STATES.has(q.state) || (q.events ?? []).some(e => e.what === "passed" || e.what === "back")
      if (!hadVerdict) continue
      const main = runDuration(q.judge)
      if (main) samples.push(main)
      if (q.short?.by && q.short.by.thread !== q.judge?.thread) {
        const prev = runDuration(q.short.by)
        if (prev) samples.push(prev)
      }
    }
  } else if (kind === "prepare") {
    for (const q of projectQuests) {
      const ev = chronological(q.events)
      for (let i = 0; i < ev.length; i++) {
        const start = ev[i]!
        if (start.what !== "step") continue
        for (let j = i + 1; j < ev.length; j++) {
          const next = ev[j]!
          if (next.what === "waits") {
            if (next.cause && EXCLUDED_WAIT_CAUSES.has(next.cause)) break
            continue
          }
          if (next.what === "paused" || next.what === "stopped") break
          const ms = next.at - start.at
          if (Number.isFinite(ms) && ms >= 0) samples.push({ at: next.at, ms })
          break
        }
      }
    }
  }

  samples.sort((a, b) => b.at - a.at)
  const recent = samples.slice(0, slowTiming.maxSamples)
  if (recent.length < slowTiming.minSamples) return undefined
  return { median: median(recent.map(s => s.ms)), count: recent.length }
}

const CAPPED_KINDS: ReadonlySet<SlowKind> = new Set(["plan", "build", "repair", "judge"])

/** 3x usual (never under 10 minutes), capped at fixedMs for clock-replaced steps, or the fixed limit when history is too thin. */
export function limitOf(kind: SlowKind, usual?: UsualSample | number, opts?: { scout?: boolean }): StepLimit {
  const isScout = !!opts?.scout
  const med = typeof usual === "number" ? usual : usual?.median
  const count = typeof usual === "number" ? undefined : usual?.count
  if (med !== undefined && Number.isFinite(med) && med >= 0) {
    const raw = Math.max(slowTiming.leastMs, med * slowTiming.factor)
    const ms = !isScout && CAPPED_KINDS.has(kind) ? Math.min(raw, slowTiming.fixedMs[kind]) : raw
    return {
      ms,
      fromHistory: med < ms,
      usual: med,
      ...(count !== undefined && { count }),
    }
  }
  return { ms: isScout ? slowTiming.scoutMs : slowTiming.fixedMs[kind], fromHistory: false }
}

/** Every open step of a quest that is over its time limit. */
export function slowSteps(
  quest: Quest,
  tasks: readonly Task[],
  usual: UsualLookup,
  now = Date.now(),
  archived?: boolean | { archived?: boolean | number },
): SlowStep[] {
  const isArchived = typeof archived === "boolean" ? archived : Boolean(archived?.archived)
  if (isArchived || !OPEN_STATES.has(quest.state)) return []

  const lookup = (kind: SlowKind) => (typeof usual === "function" ? usual(kind) : usual[kind])
  const qTasks = tasks.filter(t => t.quest === quest.id)

  const active: { kind: Exclude<SlowKind, "prepare">; n?: number; run: Run; scout?: boolean }[] = []
  if (quest.leader && quest.leader.ended === undefined) {
    active.push({ kind: "plan", run: quest.leader })
  }
  if (quest.judge && quest.judge.ended === undefined) {
    active.push({ kind: "judge", run: quest.judge })
  }
  if (quest.short?.by && quest.short.by.ended === undefined && quest.short.by.thread !== quest.judge?.thread) {
    active.push({ kind: "judge", run: quest.short.by })
  }
  for (const t of qTasks) {
    if (t.state !== "running") continue
    if (t.run && t.run.ended === undefined) {
      active.push({ kind: t.role === "repair" ? "repair" : "build", n: t.n, run: t.run, ...(t.role === "scout" && { scout: true }) })
    }
    if (t.check && t.check.ended === undefined) {
      active.push({ kind: "check", n: t.n, run: t.check })
    }
  }

  const out: SlowStep[] = []
  if (active.length) {
    for (const item of active) {
      if (quest.questions?.some(x => x.thread === item.run.thread && (x.state === "open" || (x.state === "answered" && !x.sent)))) continue
      const lim = limitOf(item.kind, lookup(item.kind), item.scout ? { scout: true } : undefined)
      const since = item.run.asked?.since ?? item.run.started
      if (now - since >= lim.ms) {
        out.push({
          kind: item.kind,
          ...(item.n !== undefined && { n: item.n }),
          thread: item.run.thread,
          server: item.run.server,
          since,
          limit: lim.ms,
          fromHistory: lim.fromHistory,
          ...(lim.usual !== undefined && { usual: lim.usual }),
          ...(lim.count !== undefined && { count: lim.count }),
          key: `${item.kind}:${item.run.thread}`,
        })
      }
    }
    return out
  }

  // No agent is running: check whether prepare is over its limit.
  const w = openWait(quest)
  if (w.open && w.cause && EXCLUDED_WAIT_CAUSES.has(w.cause)) return []
  if (quest.wants) return []
  if (proofActive(quest.proofs) || qTasks.some(t => proofActive(t.proofs))) return []

  const since = lastEvent(quest)?.at ?? quest.at
  const lim = limitOf("prepare", lookup("prepare"))
  if (now - since >= lim.ms) {
    out.push({
      kind: "prepare",
      since,
      limit: lim.ms,
      fromHistory: lim.fromHistory,
      ...(lim.usual !== undefined && { usual: lim.usual }),
      ...(lim.count !== undefined && { count: lim.count }),
      key: `prepare:${since}`,
    })
  }
  return out
}

type Streak = {
  step: EndedStep
  n?: number
  hits: { at: number; cause: SilentCause; why: string }[]
}

export const endedStepKey = (step: EndedStep, n?: number) => (n === undefined ? step : `${step}:${n}`)

/**
 * Steps where an agent ended twice in a row with cause 'answer' or 'server'
 * since that step's last real result or since resumed/stopped (or a God restart of that step).
 */
export function endedTwice(quest: Quest, _tasks: readonly Task[] = []): EndedTwiceCase[] {
  const streaks = new Map<string, Streak>()
  const resetAt = quest.twiceReset
  const reset = (step: EndedStep, n?: number) => { streaks.delete(endedStepKey(step, n)) }
  const push = (step: EndedStep, n: number | undefined, at: number, cause: SilentCause, why: string) => {
    const k = endedStepKey(step, n)
    if (resetAt && resetAt[k] !== undefined && at <= resetAt[k]!) return
    let cur = streaks.get(k)
    if (!cur) {
      cur = { step, ...(n !== undefined && { n }), hits: [] }
      streaks.set(k, cur)
    }
    cur.hits.push({ at, cause, why })
  }

  for (const e of chronological(quest.events)) {
    if (e.what === "resumed" || e.what === "stopped" || e.what === "delivered") {
      streaks.clear()
      continue
    }
    if (e.what === "planned") {
      reset("leader")
      continue
    }
    if (e.what === "passed" || e.what === "back") {
      reset("judge")
      continue
    }
    if (e.what === "done") {
      if (e.n !== undefined) {
        reset("task", e.n)
        reset("check", e.n)
      }
      continue
    }
    if (e.what !== "lost" && e.what !== "again") continue
    if (replacedByClock(e.why)) continue

    const cause = inferCause(e)
    if (cause === "limit") continue

    if (cause === "fault" || cause === "merge") {
      if (e.what === "again") {
        if (e.who === "leader") reset("leader")
        else if (e.who === "judge") reset("judge")
        else if (e.who === "check" && e.n !== undefined) reset("check", e.n)
        else if (e.n !== undefined) {
          reset("task", e.n)
          reset("check", e.n)
        }
      }
      continue
    }

    // cause is "answer" or "server"
    const why = (e.why ?? "").trim()
    if (PLAN_ANSWERED.test(why)) continue

    if (e.what === "lost") {
      if (e.who === "leader") push("leader", undefined, e.at, cause, why)
      else if (e.who === "judge") push("judge", undefined, e.at, cause, why)
      else if (e.who === "task" && e.n !== undefined) push("task", e.n, e.at, cause, why)
      else if (e.who === "check" && e.n !== undefined) push("check", e.n, e.at, cause, why)
    } else {
      if (e.who === "leader") push("leader", undefined, e.at, cause, why)
      else if (e.who === "judge") push("judge", undefined, e.at, cause, why)
      else if (e.who === "check" && e.n !== undefined) push("check", e.n, e.at, cause, why)
      else if (e.n !== undefined) push("task", e.n, e.at, cause, why)
    }
  }

  const out: EndedTwiceCase[] = []
  for (const s of streaks.values()) {
    if (s.hits.length < 2) continue
    const first = s.hits[0]!
    const second = s.hits[1]!
    const key = s.n === undefined ? `${s.step}:${first.at}` : `${s.step}:${s.n}:${first.at}`
    out.push({
      step: s.step,
      ...(s.n !== undefined && { n: s.n }),
      reasons: [first.why, second.why],
      causes: [first.cause, second.cause],
      at: second.at,
      key,
    })
  }
  return out
}

/** True when a silent-end case should hold the next automatic retry until the God decides or 10 minutes pass. */
export function held(c: EndedTwiceCase, now = Date.now()): boolean {
  return c.causes[1] === "answer" && c.step !== "check" && now - c.at < slowTiming.holdMs
}

/**
 * True when an ended-twice case currently holds its step, worked out purely from stored data:
 * - While the God's question for this key is still open, or a stored `smaller` decision for this key
 *   waits for other running tasks, it stays held even after 10 minutes.
 * - Otherwise it is held iff `held(c, now)` is true and the God has not decided this key yet
 *   (not in `quest.looked`, or still active in `quest.help.case` with this key).
 */
export function isCaseHeld(
  quest: Pick<Quest, "help" | "looked">,
  c: EndedTwiceCase,
  now = Date.now(),
): boolean {
  if (c.causes[1] !== "answer" || c.step === "check") return false
  const active = quest.help?.case?.what === "twice" && quest.help.case.key === c.key
  if (active && (quest.help?.state === "asked" || quest.help?.pending?.do === "smaller")) return true
  if (!held(c, now)) return false
  if (active) return true
  return !(quest.looked ?? []).includes(c.key)
}

/** Returns the ended-twice case currently holding `(step, n)` on `quest`, if any. */
export function heldStep(
  quest: Quest,
  step: EndedStep,
  n?: number,
  now = Date.now(),
): EndedTwiceCase | undefined {
  if (!OPEN_STATES.has(quest.state)) return undefined
  for (const c of endedTwice(quest)) {
    if (c.step !== step || c.n !== n) continue
    if (isCaseHeld(quest, c, now)) return c
  }
  return undefined
}

function fmtMinutes(ms: number): string {
  const m = ms / MIN
  if (m < 1) {
    const s = Math.max(1, Math.round(ms / 1_000))
    return s === 1 ? "1 second" : `${s} seconds`
  }
  const rounded = Math.round(m)
  return rounded === 1 ? "1 minute" : `${rounded} minutes`
}

/** Plain English line describing the usual or fixed time limit for a file the God reads. */
export function limitWords(x: Pick<SlowStep, "limit" | "usual" | "count" | "fromHistory"> | StepLimit): string {
  const limitMs = "limit" in x ? x.limit : x.ms
  if (x.fromHistory && x.usual !== undefined && x.count !== undefined) {
    return `usual here: ${fmtMinutes(x.usual)}, from ${x.count} ${x.count === 1 ? "run" : "runs"}`
  }
  if (x.usual !== undefined && x.count !== undefined) {
    return `The limit of ${fmtMinutes(limitMs)} has passed (usual here: ${fmtMinutes(x.usual)}, from ${x.count} ${x.count === 1 ? "run" : "runs"})`
  }
  if (x.usual !== undefined) {
    return `The limit of ${fmtMinutes(limitMs)} has passed (usual here: ${fmtMinutes(x.usual)})`
  }
  return `There is too little history here to say what is usual; the fixed limit of ${fmtMinutes(limitMs)} has passed`
}

const LIFE_SCRIPT = `d="$HOME/ichor/projects/$ID"
[ -d "$d/.git" ] || exit 0
[ -n "$BRANCH" ] || exit 0
wt=$(git -C "$d" worktree list --porcelain 2>/dev/null | WANT="refs/heads/$BRANCH" awk '
  /^worktree / { w = substr($0, 10) }
  /^branch / { if (substr($0, 8) == ENVIRON["WANT"]) { print w; exit } }
')
ct=
if [ -n "$wt" ] && [ -d "$wt" ]; then
  ct=$(git -C "$wt" log -1 --format=%ct HEAD 2>/dev/null || true)
fi
if [ -z "$ct" ]; then
  ct=$(git -C "$d" log -1 --format=%ct "refs/heads/$BRANCH" 2>/dev/null || true)
fi
[ -n "$ct" ] && printf '@commit %s\\n' "$ct"
if [ -n "$wt" ] && [ -d "$wt" ]; then
  LC_ALL=C find "$wt" \\( -name .git -o -name node_modules \\) -prune -o -type f -printf '%T@\\t%P\\n' 2>/dev/null | awk -F'\\t' '
    BEGIN { max = -1 }
    NF >= 2 && ($1 + 0) > max { max = $1 + 0; ts = $1; name = substr($0, index($0, "\\t") + 1) }
    END { if (name != "") printf "@file %s\\t%s\\n", ts, name }
  '
fi`

/** Reads the three signs of life for a running agent: thread updatedAt/status, newest commit, newest changed file. Never throws. */
export async function readLife(
  r: Run,
  project: Pick<Project, "id"> | string,
  opts?: { server?: Server; look?: (r: Run) => Promise<Look> },
): Promise<Life> {
  const projectId = typeof project === "string" ? project : project.id
  const server = opts?.server ?? get("server", r.server)
  const lookFn = opts?.look ?? ((runRef: Run) => look(runRef, true))

  const lookPromise = Promise.resolve()
    .then(() => lookFn(r))
    .catch((): Look => ({ state: "unknown", text: "", link: r.link }))

  const gitPromise: Promise<Ran | undefined> = server && r.branch
    ? run(server, LIFE_SCRIPT, { ID: projectId, BRANCH: r.branch }, "", slowTiming.lifeTimeoutMs).catch(() => undefined)
    : Promise.resolve(undefined)

  const [looked, ran] = await Promise.all([lookPromise, gitPromise])

  const life: Life = { state: looked.state }
  if (looked.updatedAt) {
    const parsed = Date.parse(looked.updatedAt)
    if (Number.isFinite(parsed)) life.threadAt = parsed
  }

  if (ran?.ok && ran.out) {
    const cm = /^@commit (\d+)$/m.exec(ran.out)
    if (cm) {
      const ts = Number(cm[1]) * 1_000
      if (Number.isFinite(ts)) life.commitAt = ts
    }
    const fm = /^@file ([0-9]+(?:\.[0-9]+)?)\t(.+)$/m.exec(ran.out)
    if (fm) {
      const ts = Math.round(Number(fm[1]) * 1_000)
      if (Number.isFinite(ts)) {
        life.fileAt = ts
        life.file = fm[2]!
      }
    }
  }

  return life
}

/** 'alive' when any sign is younger than 20 minutes; 'quiet' only when all three were read and all are older; else 'unknown'. */
export function quietFor(life: Pick<Life, "threadAt" | "commitAt" | "fileAt">, now = Date.now()): QuietState {
  const signs = [life.threadAt, life.commitAt, life.fileAt]
  const known = signs.filter((t): t is number => typeof t === "number" && Number.isFinite(t))
  if (known.some(t => now - t < slowTiming.quietMs)) return "alive"
  if (known.length === 3) return "quiet"
  return "unknown"
}
