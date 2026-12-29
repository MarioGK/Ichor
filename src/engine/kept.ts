/** What the engine keeps with a quest, a task and an agent, and the small helpers of every step. Knows only the store. */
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
/** Maximum time to collect concurrent local releases while Ichor checks are running. */
export const RELEASE = { everyMs: 12_000 }
/** A Leader may wait for so many open quests that the wish did not name. */
export const WAITS_MOST = 3
export const FINDING_MAX = 50_000
export const FINDINGS_MAX = 100
export const PLAN_TOTAL_MAX = 80_000
export const PLAN_TASKS_MAX = 20

/** Fields that types.ts does not name. The store keeps them with the rest of the document. */
export type Kept = Quest & {
  /** Private release key, cleared at first admission after all prerequisites deliver. */
  planHold?: string
  /** Added task number identifies the revision, even for the same Git tree. */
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
  /** A recovered release must never be reverted automatically for a later page failure. */
  recoveredRelease?: string
  workerStart?: WorkerStart
  rest?: prompts.Rest
  /** Work taken back before this quest was repaired. */
  earlier?: UndoRange[]
  /** The notes that it was made from. */
  notes?: string[]
  /** Original prefix of notes before private additions, and authenticated posting action if any. */
  posting?: { notes: number; creator?: string }
  requesterHops?: Record<string, number>
  learned?: { memory: string[]; skills: { name: string; text: string }[] }
  helped?: string[]
  /** What the judge found, round by round. */
  found?: string[]
  /** Leaders or judges that gave nothing usable. */
  tries?: number
  /** The last commit an Angel gave a verdict on and what it saw there. The next Angel looks at what changed since. */
  reviewed?: import("./review-scope.ts").Reviewed
  /** The plan of the review of this version: which checks Seraphim do beside the Angel, and what they saw. */
  review?: import("../seraphim.ts").Review
  flashFailures?: { commit?: string; count: number; images: number; stop?: string }
  /** How many Leaders and judges were started. It names their branches, so a start repeated after a crash finds the first one. */
  starts?: number
  /** The Leader has its points and is free; then the threads and branches are cleared away. */
  closed?: boolean
  cleaned?: boolean
  /** Quest numbers this quest waited behind before starting. */
  waited?: number[]
  /** Every thread ever started for this quest, so parked refs go away at the end. */
  threads?: string[]
  /** Independent delivery left a recovery checkout whose terminal evidence is incomplete. */
  retainedCheckouts?: import("../delivery-retention.ts").RetainedCheckouts
  /** Main moved while this quest was open; merged early in working(). */
  moved?: { at: number; by?: string }
  /** Left from the time of the short helper check. A quest that still has it goes on to the test before going live. */
  short?: { judged: string; by?: Run; tries?: number; checks?: number; commit?: string; files?: { shared: string[]; quest: string[]; main: string[] } }
  /** When this quest was admitted to start working. */
  began?: number
  resuming?: boolean
  /** Untouched quest branch must be brought to newest main before the first task starts. */
  resetBranch?: boolean
  /** Joined commit for which quest.proofs already passed, avoiding repeated joins and proof runs. */
  provedCommit?: string
  /** Raw shared check receipts while the rest of this candidate waits. */
  sharedProgress?: import("./shared-progress.ts").SharedProgress
  /** Exact pending worker receipts for a joined release, never a verdict. */
  releaseBuilds?: import("./release-handoff.ts").ReleaseBuilds
  reviewCheckpoint?: import("./review-checkpoint.ts").ReviewCheckpoint
  /** One fresh comparison per candidate after a missing remote main ref. */
  mainProofRetry?: { commit: string; run: string }
  /** Tips whose checks failed exactly as the old main did, and the join with newer main that was made for each. */
  mainRefresh?: import("./inherited-failure.ts").MainRefresh[]
  /** Newer main was merged into this branch before the last join. */
  joinedMain?: boolean
  /** Which checks of finished parts a smaller cut left required. */
  scope?: ProofScope
  /** Joined commit that already passed the fast-lane forbidden-place check. */
  smallChecked?: string
  /** Last batch selected, even when Git failed before a workshop opened. */
  releaseTurn?: { key: string; batch: string; at: number; errors?: number; until?: number }
  /** Exact release attempted for this tip, in case the push succeeds before its reply is recorded. */
  landing?: { tip: string; head: string; base: string }
  /** The exact version that was compiled and tested, and the quests that were in it. */
  tested?: { commit: string; base?: string; tree: string; ref?: string; with: number[] }
  /** What a test that runs now is made of. After a restart of Ichor the same version is tested on, and what was finished counts. */
  trying?: { join: string; commits: string; server?: string }
  /** It is finished and clashes with main. It is joined once, when it has the turn. */
  clash?: Clash
  /** It has the turn: until it is live nothing lands that would clash with it. */
  turn?: Turn
  /** It rides on the branch of this quest and goes live together with it. */
  ride?: number
  /** It left a train, or the train was too slow: now it goes alone. */
  noRide?: boolean
  /** Its branch goes back to this commit, because the quests that were joined into it left. */
  unjoin?: string
  /** Rounds in which only the shared test failed. They are no verdict of the Angel, so they do not count towards giving up. */
  testRounds?: number
  /** Tests that were wrong themselves and were put right, in the words of those who did it. The Angel looks at exactly these. */
  testsRighted?: string[]
  /** The Leader or the Angel was replaced once because it took too long. */
  slow?: { leader?: boolean; judge?: boolean; /** The Angel of a small quest was asked for its answer. */ told?: boolean; /** What the Leader that took too long had found. */ said?: string }
  /** The version that the Angel passed. When only a join with main came after it, the Angel looks at that join alone. */
  passed?: string
  /** It failed together with others, so it is tried by itself before it goes live. */
  alone?: boolean
  /** True once the current Leader was told once that files from another open quest cannot be waited for. */
  absentAsked?: boolean
  /** Pending shorter() feedback saved when a Leader tool question interrupted it. */
  retryShorter?: ShorterPending
  /** True after a non-limit failed sound turn so the next try uses words. */
  soundFailed?: { leader?: boolean; judge?: boolean }
  leader?: Run & { absentRetry?: { since: number; at: number } }
  /** It went live in one train: the others of it, its own version before they were joined, and the quest made to take it out. */
  train?: Train
  undo?: NonNullable<Quest["undo"]> & { revision?: string }
}
/** `seen` marks the answer that was there before the thread was written to, so it is not read as the new one. */
export type KeptRun = Run & { repairTurns?: import("./repair-turns.ts").RepairTurn[] }
export type KeptTask = Task & Preference & {
  run?: KeptRun
  repairEvidence?: import("./repair-capture.ts").CaptureReservation
  failedRepair?: import("../failed-repair-backup.ts").FailedRepair
  /** Token of a detached offer cancelled by a guard before transport. Only
   * the adjacent historical submit and clear versions prove cancellation. */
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
  /** Explicit opt-in for a measurement-only tester. Absence always means required. */
  optionalMeasurement?: true
  workerStart?: WorkerStart
  collisionRetry?: { original: WorkerStart; fingerprint: string; count: number; wish: number; at: number }
  /** Bump only after a definitive branch collision, never for a lost launch response. */
  branchRetry?: number
  /** True after a non-limit failed sound turn so the next try uses words. */
  soundFailed?: boolean
  /** It was given to another agent once because it took too long. */
  slow?: boolean
  /** Goes on in the thread of the part that it repairs, while others repair other failures. */
  together?: boolean
  /** Extra proof entries named by the agent, proven together with `prove`. */
  agentProve?: Prove[]
  /** Commit (or quest-branch head for a branchless tester) that is ready to go on the quest's branch. */
  proved?: string
  /** Quest-branch head for proving a tester that pushed no branch. */
  proofTarget?: string
  /** A repair of what the shared test found, not of what the Angel found. */
  tested?: boolean
  /** True on Ichor-created tasks where the agent must name proof (an added wish). */
  needsProof?: boolean
  /** Pictures named by the builder, taken over before settling the thread. */
  shots?: { file: string; what: string }[]
  /** True after a task went back once for a missing picture, so next time it stays state none. */
  picAsked?: boolean
  /** Unusable helper answers for the current commit. */
  checkTries?: number
  /** How many helper checks were started for this task, to name their branches. */
  checkStarts?: number
  /** Send a failed check's or proof's reason back into the builder's own thread when working. */
  retryRun?: boolean
  /** True when the retry reason came from Ichor running the task's proof itself. */
  retryProof?: boolean
  /** Send a merge conflict, or the newer work it asked for, back into the builder's own thread without counting a failed try. */
  retryMerge?: { files: string[]; questBranch: string; need?: string }
  /** It said that it needs work from the main branch and got it. Only once for each task. */
  gotMain?: boolean
  mergeTries?: number
  /** Merge task context (one line about what the other change wanted). */
  merge?: { other?: string }
  /** Commit already verified with git merge-tree before starting a helper check. */
  mergeOk?: string
  /** Total quest words when a repair task was made, so only newer words are shown. */
  wordsAt?: number
  /** Hand delivery left an unresolved checkout on this exact rental. */
  retainedRental?: { instance: string; made: number }
  /** Confirmed only after the matching rental went to sleep. */
  sleepCopy?: { thread: string; branch: string; server: string; made: number; asleep: number; commit: string }
  /** Ended attempts whose exact saved commit another worker already continued from. */
  handoffs?: { thread: string; server: string; branch: string; started: number; commit: string }[]
  /** Previous run whose unfinished work may be parked, after a limit or lost server. */
  parked?: {
    /** Earlier completed turns were on an owned checkout. No pickup may publish over them. */
    ownedMerge?: { tip: string; offered: number; stamp: string }
    /** Revalidate the exact sibling join and sleeping author before sending the first repair. */
    siblingMerge?: { tip: string; owner: string; offered: number; copy: NonNullable<KeptTask["sleepCopy"]>; stamp: string }
    thread: string; branch?: string; snapshot?: string; /** sendBack never submitted the repair to this earlier worker. */ unsentRepair?: true; /** A timeout may leave turns queued on the original worker. */ verifyTerminal?: boolean; /** The server it left, why, and its last words, for the one who goes on. */ from?: string; why?: string; said?: string }
  /** How often it changed its server only to make things even. */
  moves?: number
  /** Legacy word counter read once by effectiveHeard for tasks stored before Run.heard existed. */
  wordsHad?: number
  /** Append-only snapshots archived when an owner confirms recovery retry for a held task. */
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

/** The thread is still the one that was looked at, and nobody wrote into it meanwhile. */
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
