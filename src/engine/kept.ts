import type { WorkerStart } from "./worker-start.ts"
import type { ShorterPending } from "../ask-run.ts"
import * as prompts from "../prompts.ts"
import type { ProofScope } from "../proof-scope.ts"
import { clean } from "../quest-text.ts"
import { seraphRuns } from "../seraphim.ts"
import { all, get } from "../store.ts"
import type { Clash, Turn } from "../turn.ts"
import type { UndoRange } from "../undo.ts"
import type { Train } from "../undo-train.ts"
import type { Prove, Quest, Run, Task } from "../types.ts"
import type { TaskRecoveryHoldKind } from "../recovery-hold.ts"
import type { Preference } from "../task-dispatch.ts"
import { eventsAfterLarge } from "./lane.ts"
import { busy } from "../quests.ts"

export const TRIES = 3
export const ROUNDS = 3
export const RELEASE = { everyMs: 12_000 }
export const WAITS_MOST = 3
export const FINDING_MAX = 50_000
export const FINDINGS_MAX = 100
export const PLAN_TOTAL_MAX = 80_000
export const PLAN_TASKS_MAX = 20

export type Kept = Quest & {
  planHold?: string
  reviewTask?: number
  reviewAddition?: string
  voiceHold?: {
    state: Quest["state"]
    unknown?: string
    check?: import("../voice-receipt.ts").VoiceReceipt
    heard?: number
    task?: string
    answer?: { id: string; revision: number; repeat: boolean; correction?: boolean }
  }
  voiceLaunch?: { run: Run; task?: string }
  recoveredRelease?: string
  workerStart?: WorkerStart
  rest?: prompts.Rest
  earlier?: UndoRange[]
  notes?: string[]
  posting?: { notes: number; creator?: string }
  requesterHops?: Record<string, number>
  learned?: { memory: string[]; skills: { name: string; text: string }[] }
  helped?: string[]
  found?: string[]
  tries?: number
  reviewed?: import("./review-scope.ts").Reviewed
  review?: import("../seraphim.ts").Review
  flashFailures?: { commit?: string; count: number; images: number; stop?: string }
  starts?: number
  closed?: boolean
  cleaned?: boolean
  waited?: number[]
  threads?: string[]
  retainedCheckouts?: import("../delivery-retention.ts").RetainedCheckouts
  moved?: { at: number; by?: string }
  short?: { judged: string; by?: Run; tries?: number; checks?: number; commit?: string; files?: { shared: string[]; quest: string[]; main: string[] } }
  began?: number
  resuming?: boolean
  resetBranch?: boolean
  provedCommit?: string
  reviewCheckpoint?: import("./review-checkpoint.ts").ReviewCheckpoint
  mainProofRetry?: { commit: string; run: string }
  mainRefresh?: import("./inherited-failure.ts").MainRefresh[]
  joinedMain?: boolean
  scope?: ProofScope
  smallChecked?: string
  releaseTurn?: { key: string; batch: string; at: number; errors?: number; until?: number }
  landing?: { tip: string; head: string; base: string }
  tested?: { commit: string; base?: string; tree: string; ref?: string; with: number[] }
  trying?: { join: string; commits: string; server?: string }
  clash?: Clash
  turn?: Turn
  ride?: number
  noRide?: boolean
  unjoin?: string
  testRounds?: number
  testsRighted?: string[]
  slow?: { leader?: boolean; judge?: boolean;  told?: boolean;  said?: string }
  passed?: string
  alone?: boolean
  absentAsked?: boolean
  retryShorter?: ShorterPending
  soundFailed?: { leader?: boolean; judge?: boolean }
  leader?: Run & { absentRetry?: { since: number; at: number } }
  train?: Train
  undo?: NonNullable<Quest["undo"]> & { revision?: string }
}
export type KeptRun = Run & { repairTurns?: import("./repair-turns.ts").RepairTurn[] }
export type KeptTask = Task & Preference & {
  run?: KeptRun
  repairEvidence?: import("./repair-capture.ts").CaptureReservation
  failedRepair?: import("../failed-repair-backup.ts").FailedRepair
  siblingCancelled?: string
  workerRepairs?: { key: string; count: number; scoutQueuedAt?: number; pickup?: { retryAt: number; why: string } }
  providerRecovery?: {
    attempts: number
    phase: "waiting" | "checking" | "preserving" | "blocked"
    why: string
    thread: string
    started: number
    retryAt?: number
    rolling?: boolean
    providerRetryAt?: number
    saved?: string
    providerWhy?: string
    server?: string
    branch?: string
    stop?: "denied" | "unconfirmed"
    runId?: string
    token?: string
  }
  optionalMeasurement?: true
  workerStart?: WorkerStart
  collisionRetry?: { original: WorkerStart; fingerprint: string; count: number; wish: number; at: number }
  branchRetry?: number
  soundFailed?: boolean
  slow?: boolean
  together?: boolean
  agentProve?: Prove[]
  proved?: string
  proofTarget?: string
  tested?: boolean
  needsProof?: boolean
  shots?: { file: string; what: string }[]
  picAsked?: boolean
  checkTries?: number
  checkStarts?: number
  retryRun?: boolean
  retryProof?: boolean
  retryMerge?: { files: string[]; questBranch: string; need?: string }
  gotMain?: boolean
  mergeTries?: number
  merge?: { other?: string }
  mergeOk?: string
  wordsAt?: number
  retainedRental?: { instance: string; made: number }
  sleepCopy?: { thread: string; branch: string; server: string; made: number; asleep: number; commit: string }
  handoffs?: { thread: string; server: string; branch: string; started: number; commit: string }[]
  parked?: {
    ownedMerge?: { tip: string; offered: number; stamp: string }
    siblingMerge?: { tip: string; owner: string; offered: number; copy: NonNullable<KeptTask["sleepCopy"]>; stamp: string }
    thread: string; branch?: string; snapshot?: string;  unsentRepair?: true;  verifyTerminal?: boolean;  from?: string; why?: string; said?: string }
  moves?: number
  wordsHad?: number
  recoveryHistory?: {
    at: number
    by?: string
    kind: TaskRecoveryHoldKind
    reason: string
    verifiedTip?: string
    run?: KeptTask["run"]
    parked?: KeptTask["parked"]
    workerRepairs?: KeptTask["workerRepairs"]
    siblingCancelled?: string
    collisionRetry?: KeptTask["collisionRetry"]
    providerRecovery?: KeptTask["providerRecovery"]
  }[]
}

export const message = (e: unknown) => e instanceof Error ? e.message : String(e)
export const hash = (s: string) => Bun.hash(s).toString(36)

export { clean }
export const list = (x: unknown, most: number): any[] => Array.isArray(x) ? x.slice(0, most) : []
export const texts = (x: unknown, most: number, max: number) => list(x, most).map(v => clean(v, max)).filter(Boolean)

export function taskBranch(base: string, q: Kept, t: KeptTask) {
  const retry = t.branchRetry ? ` ${t.id} ${t.branchRetry}` : ""
  return `${base}-${t.n}-${hash(`${q.starts ?? 0} ${t.run?.thread ?? ""}${retry}`).slice(0, 5)}`
}

export const tasksOf = (q: Quest) => all("task").filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)
export const branchOf = (q: Quest) => `ichor/q${q.n}`
export const fresh = (q: Quest) => get("quest", q.id) as Kept | undefined

export const parseFiles = (out: string, tag = "@file ") =>
  [...new Set(out.split("\n").filter(l => l.startsWith(tag)).map(l => l.slice(tag.length).trim()).filter(Boolean))].slice(0, 40)

export const highestTask = (q: Quest, tasks: Task[]) =>
  Math.max(0, ...tasks.map(t => t.n), ...eventsAfterLarge(q).filter(e => e.what === "begun" || e.what === "done" || e.what === "again").map(e => e.n ?? 0))

export const unchanged = (now: Run | undefined, r: Run) => now?.thread === r.thread && now.started === r.started

export const sameNums = (a?: number[], b?: number[]) => (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((v, i) => v === b?.[i])
export const hasBegun = (q: Quest, tasks = tasksOf(q)) =>
  !!q.replanned || q.round > 1
  || tasks.some(t => (t as KeptTask).workerStart || t.state !== "waiting" || t.tries > 0 || !!t.run)
  || eventsAfterLarge(q).some(e => e.what === "begun" || e.what === "done")
export const hasLiveAgent = (q: Quest, tasks: Task[]) =>
  !!(q.leader && !q.leader.ended) || !!(q.judge && !q.judge.ended) || seraphRuns(q).some(r => !r.ended)
  || tasks.some(t => (q.state === "paused" || q.state === "stopped" || q.state === "stuck")
    ? t.state === "running" || busy.has(`task ${t.id}`)
    : t.state === "running" && ((!!t.run && !t.run.ended) || (!!t.check && !t.check.ended)))
