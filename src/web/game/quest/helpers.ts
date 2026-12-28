/** Shared types, constants, and pure helpers for the Game-HUD Quest Page. */
import type { ChangesInitial, ChangesLoader } from "../../changes.tsx"
import { hasLocalFileRef, parsePlace, questHref, type PlaceScope } from "../../places.ts"
import { shortModel } from "../../promises.tsx"
import type { Usual } from "../../../status.ts"
import type { TaskChangeCount } from "../../tasks.tsx"
import type { AgentRun, Leader, Media, Message, Project, Quest, Server, Task, Tavern, User } from "../../../types.ts"
import type { QuestGlance } from "../types.ts"

export type QuestTab = "quest" | "agents" | "changes" | "proof"

export const QUEST_TABS: readonly { id: QuestTab; label: string }[] = [
  { id: "quest", label: "Quest" },
  { id: "agents", label: "Agents" },
  { id: "changes", label: "Changes" },
  { id: "proof", label: "Proof" },
]

export type TaskWithChecks = Task & { checks?: { what: string; saw: string; passed?: boolean }[] }

export const DETAIL_TARGETS = new Set([
  "details", "anyway", "why", "party", "models", "commit", "leftover", "learned", "hardness", "timeline", "notes",
])

export const PROOF_TARGETS = new Set([
  "proof", "evidence", "rounds", "shots", "checks", "later",
])

/** Present "Angel" in all visible UI text even if older stored/status strings still say the old name. */
export function angelWords(s: string): string {
  return s
    .replace(/\bThe Judge\b/g, "The Angel")
    .replace(/\bthe Judge\b/g, "the Angel")
    .replace(/\bA Judge\b/g, "An Angel")
    .replace(/\ba Judge\b/g, "an Angel")
    .replace(/\bJudge\b/g, "Angel")
    .replace(/\bJudging\b/g, "With the Angel")
    .replace(/\bjudged\b/g, "tried")
}

/** Normalize prose for exact/near-exact deduplication (title vs gets, why vs you). */
export function normProse(s?: string): string {
  return (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
}

/** Human-friendly duration without letter soup ("4 h 58", "30 min", "12 s"). */
export function humanDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  const rem = m % 60
  return rem > 0 ? `${h} h ${rem} m` : `${h} h`
}

/** Human-friendly model phrase ("spark, medium"). */
export function humanModel(raw?: string): string | undefined {
  if (!raw) return undefined
  const s = shortModel(raw)
  return s || undefined
}

export function isVisibleEl(el: HTMLElement): boolean {
  return el.getClientRects().length > 0
}

export function queryVisible(root: HTMLElement, selector: string): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(selector)].filter(isVisibleEl)
}

export function parseTaskTarget(target?: string): string | undefined {
  if (!target) return undefined
  if (target.startsWith("task/")) {
    try { return decodeURIComponent(target.slice(5)) } catch { return target.slice(5) }
  }
  if (target.startsWith("task:")) {
    try { return decodeURIComponent(target.slice(5)) } catch { return target.slice(5) }
  }
  return undefined
}

export function parseNoteTarget(target?: string): string | undefined {
  if (!target) return undefined
  if (target.startsWith("note/")) {
    const raw = target.slice(5)
    try { return decodeURIComponent(raw) } catch { return raw }
  }
  if (target.startsWith("note:")) {
    const raw = target.slice(5)
    try { return decodeURIComponent(raw) } catch { return raw }
  }
  return undefined
}

export function pickVisibleElement(root: HTMLElement, selector: string): HTMLElement | null {
  const matches = [...root.querySelectorAll<HTMLElement>(selector)]
  if (!matches.length) return null
  const isShown = (el: HTMLElement) => {
    for (let cur: HTMLElement | null = el; cur && cur !== root; cur = cur.parentElement) {
      if (getComputedStyle(cur).display === "none") return false
    }
    return true
  }
  return matches.find(isShown) ?? matches[0] ?? null
}

export function parseChangesTarget(
  scope: PlaceScope,
  questId: string,
  target?: string,
): { view: string; path?: string; line?: number } {
  if (!target || target === "changes") return { view: "quest" }
  const full = `${questHref(scope, questId)}/${target}`
  const parsed = parsePlace(full)
  if (parsed?.kind === "changes") {
    return { view: parsed.view, path: parsed.path, line: parsed.line }
  }
  return { view: "quest" }
}

/** Determines which of the four tabs a jump target opens. */
export function tabForTarget(target?: string, q?: Quest, hasRounds = false): QuestTab {
  if (!target) return "quest"
  if (target === "agents" || target === "threads") return "agents"
  if (target === "changes" || target.startsWith("changes/")) return "changes"
  if (PROOF_TARGETS.has(target)) return "proof"
  if (target === "result") {
    return q?.evidence?.length || q?.found?.length || hasRounds ? "proof" : "quest"
  }
  return "quest"
}

/** Synthesizes AgentRun records from a quest and its tasks when no preloaded/server list is available (for SSR/tests). */
export function synthQuestAgents(q: Quest, tasks: readonly Task[]): AgentRun[] {
  const byThread = new Map<string, AgentRun>()
  for (const a of q.agents ?? []) byThread.set(a.thread, a)
  const add = (r: { server: string; thread: string; model: string; branch?: string; started: number; ended?: number } | undefined, role: AgentRun["role"], extra: { n?: number; round?: number } = {}) => {
    if (!r?.thread || byThread.has(r.thread)) return
    byThread.set(r.thread, {
      thread: r.thread,
      role,
      ...extra,
      server: r.server,
      model: r.model,
      ...(r.branch && { branch: r.branch }),
      started: r.started,
      ...(r.ended !== undefined && { ended: r.ended }),
      state: r.ended ? "done" : q.state === "stopped" ? "stopped" : "running",
    })
  }
  add(q.leader, "leader")
  if (q.short?.by) add(q.short.by, "judge", { round: q.round })
  add(q.judge, q.short ? "short" : "judge", { round: q.round })
  for (const t of tasks) {
    add(t.run, t.role ?? "builder", { n: t.n })
    add(t.check, "check", { n: t.n })
  }
  return [...byThread.values()].sort((a, b) => a.started - b.started || a.thread.localeCompare(b.thread))
}

/** Checks whether any agent-written text on this quest contains a local file or worktree path. */
export function questHasLocalPaths(q: Quest, tasks: readonly Task[]): boolean {
  if (hasLocalFileRef(q.built) || hasLocalFileRef(q.look) || hasLocalFileRef(q.why) || hasLocalFileRef(q.goal)) return true
  if (q.plan) {
    if (hasLocalFileRef(q.plan.summary)) return true
    if (q.plan.assumed?.some(hasLocalFileRef) || q.plan.risks?.some(hasLocalFileRef) || q.plan.tests?.some(hasLocalFileRef)) return true
  }
  if (q.evidence?.some(hasLocalFileRef) || q.found?.some(hasLocalFileRef)) return true
  if (q.findings?.some(f => hasLocalFileRef(f.text))) return true
  if (q.events?.some(e => hasLocalFileRef(e.why))) return true
  if (q.learned && (q.learned.memory.some(hasLocalFileRef) || q.learned.skills.some(s => hasLocalFileRef(s.text)))) return true
  for (const t of tasks) {
    if (hasLocalFileRef(t.brief) || hasLocalFileRef(t.done_means) || hasLocalFileRef(t.why) || hasLocalFileRef(t.summary) || hasLocalFileRef(t.checked)) return true
    if (t.notes?.some(hasLocalFileRef) || t.tried?.some(hasLocalFileRef)) return true
    const tc = (t as TaskWithChecks).checks
    if (tc?.some(c => hasLocalFileRef(c.what) || hasLocalFileRef(c.saw))) return true
  }
  return false
}

export type QuestPageViewProps = {
  q?: Quest
  questId?: string
  tasks: Task[]
  quests?: Quest[]
  allTasks?: Task[]
  messages?: Message[]
  servers?: Server[]
  hero?: Leader
  project?: Project
  leaders: Leader[]
  users: User[]
  media: Media[]
  notes?: readonly Tavern[]
  me?: User
  usualMap?: Usual
  titleOf?: (n: number) => string | undefined
  laterQuest?: Quest
  locked?: boolean
  guest?: boolean
  glance?: QuestGlance
  backTo: string
  backLabel: string
  backShort: string
  target?: string
  jumpSeq?: number
  now?: number
  connected?: boolean
  reconnectKey?: number
  wrong?: string
  tell: (what: string, text?: string) => boolean
  onAnswer?: (questionId: string, text: string) => boolean
  onBack?: () => void
  onRestore?: () => void
  onGo?: (hash: string) => void
  openProofKeys?: ReadonlySet<string>
  proofOutputs?: Readonly<Record<string, string>>
  /** Optional preloaded agents list for Agents tab (SSR/tests). */
  agents?: readonly AgentRun[]
  loadAgents?: (questId: string, signal?: AbortSignal) => Promise<AgentRun[]>
  /** Optional preloaded changed file paths for `place` resolution (SSR/tests). */
  changedFiles?: readonly string[]
  /** Optional preloaded quest-level changes count (SSR/tests). */
  questChanges?: TaskChangeCount
  /** Optional preloaded per-task change counts (SSR/tests). */
  taskCounts?: Readonly<Record<number, TaskChangeCount>>
  loadTaskCount?: ((questId: string, taskN: number, signal?: AbortSignal) => Promise<TaskChangeCount | undefined>) | null
  /** Optional overrides for ChangesView (tests). */
  changesLoad?: Partial<ChangesLoader>
  changesInitial?: ChangesInitial
  /** True while an unloaded older quest is being fetched on demand. */
  loadingQuest?: boolean
}
