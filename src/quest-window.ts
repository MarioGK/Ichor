/**
 * Pure windowing for finished quests and proof media so WebSocket `hello` sends only what the user
 * needs right now, while older finished quests (and their tasks/tavern/media) load on demand.
 */
import { isProofMedia } from "./proof-media.ts"
import type { Media, Message, Quest, Task, Tavern } from "./types.ts"

/** How many finished (delivered/stopped) quests per workspace are included in initial `hello` beyond the last 24 hours. */
export const RECENT_DONE_PER_PROJECT = 10
/** Always include finished quests ended within this window so "Live today" is complete. */
export const RECENT_DONE_WINDOW_MS = 24 * 60 * 60_000
/** Default batch size when the user clicks "Load older". */
export const OLDER_QUESTS_PAGE = 25
export const OLDER_QUESTS_MAX = 200

export const isFinishedQuest = (q: Pick<Quest, "state">): boolean =>
  q.state === "delivered" || q.state === "stopped"

export const questFinishedAt = (q: Pick<Quest, "ended" | "at">): number =>
  typeof q.ended === "number" && Number.isFinite(q.ended) ? q.ended : q.at

/** Deterministic newest-first ordering for finished quests. */
export function compareFinishedDesc(a: Pick<Quest, "id" | "ended" | "at">, b: Pick<Quest, "id" | "ended" | "at">): number {
  const diff = questFinishedAt(b) - questFinishedAt(a)
  return diff !== 0 ? diff : b.id.localeCompare(a.id)
}

export type WindowResult = {
  quests: Quest[]
  tasks: Task[]
  tavern: Tavern[]
  media: Media[]
  deferredQuests: Set<string>
  moreQuests: Record<string, number>
}

/**
 * Keeps all open quests, finished quests from the last 24h, the newest `RECENT_DONE_PER_PROJECT`
 * finished quests per workspace, and any quest referenced by visible messages or open-quest links.
 * Defers older finished quests along with their tasks and quest-bound tavern notes.
 * Strips auto-generated `proof-*.txt` media rows (fetched lazily via `/media/:id` when opened).
 */
export function windowDocs(input: {
  quests: readonly Quest[]
  tasks: readonly Task[]
  tavern: readonly Tavern[]
  messages: readonly Message[]
  media: readonly Media[]
  now?: number
  recentPerProject?: number
}): WindowResult {
  const now = input.now ?? Date.now()
  const limit = input.recentPerProject ?? RECENT_DONE_PER_PROJECT
  const cutoff = now - RECENT_DONE_WINDOW_MS

  const keepIds = new Set<string>()
  const openByProjectN = new Map<string, Set<number>>()
  const finishedByProject = new Map<string, Quest[]>()

  for (const q of input.quests) {
    if (!isFinishedQuest(q)) {
      keepIds.add(q.id)
      if (q.before) for (const depId of q.before) keepIds.add(depId)
      if (q.laterQuest !== undefined) {
        let ns = openByProjectN.get(q.project)
        if (!ns) openByProjectN.set(q.project, ns = new Set())
        ns.add(q.laterQuest)
      }
    } else {
      let arr = finishedByProject.get(q.project)
      if (!arr) finishedByProject.set(q.project, arr = [])
      arr.push(q)
    }
  }

  for (const m of input.messages) {
    if (m.quest) keepIds.add(m.quest)
    if (m.about) keepIds.add(m.about)
    if (m.questChat) keepIds.add(m.questChat)
    if (m.re?.quest) keepIds.add(m.re.quest)
  }

  const deferredQuests = new Set<string>()
  const moreQuests: Record<string, number> = {}

  for (const [project, list] of finishedByProject) {
    list.sort(compareFinishedDesc)
    const linkedNs = openByProjectN.get(project)
    let recentCount = 0
    let deferredCount = 0
    for (const q of list) {
      const keep =
        keepIds.has(q.id) ||
        (linkedNs?.has(q.n) ?? false) ||
        questFinishedAt(q) >= cutoff ||
        recentCount < limit
      if (keep) {
        keepIds.add(q.id)
        recentCount++
      } else {
        deferredQuests.add(q.id)
        deferredCount++
      }
    }
    if (deferredCount > 0) moreQuests[project] = deferredCount
  }

  const quests = input.quests.filter(q => keepIds.has(q.id))
  const tasks = input.tasks.filter(t => !deferredQuests.has(t.quest))
  const tavern = input.tavern.filter(t => !t.quest || !deferredQuests.has(t.quest))
  const media = input.media.filter(m => !isProofMedia(m))

  return { quests, tasks, tavern, media, deferredQuests, moreQuests }
}

/**
 * Selects the next page of older finished quests strictly older than `(before, beforeId)` (or all
 * remaining if `all` is true), or a single quest by `id`, plus how many older finished quests remain.
 */
export function selectOlderQuests(
  visibleQuests: readonly Quest[],
  opts: { project?: string; before?: number; beforeId?: string; limit?: number; all?: boolean; id?: string },
): { picked: Quest[]; remainingByProject: Record<string, number> } {
  if (opts.id) {
    const match = visibleQuests.find(q => q.id === opts.id && (!opts.project || q.project === opts.project))
    return { picked: match ? [match] : [], remainingByProject: {} }
  }

  const finished = visibleQuests
    .filter(q => isFinishedQuest(q) && (!opts.project || q.project === opts.project))
    .sort(compareFinishedDesc)

  const older = opts.before === undefined
    ? finished
    : finished.filter(q => {
        const at = questFinishedAt(q)
        if (at < opts.before!) return true
        if (at === opts.before! && opts.beforeId) return q.id.localeCompare(opts.beforeId) < 0
        return false
      })

  const limit = opts.all
    ? older.length
    : Math.max(1, Math.min(OLDER_QUESTS_MAX, Math.floor(opts.limit ?? OLDER_QUESTS_PAGE)))
  const picked = older.slice(0, limit)
  const rest = older.slice(picked.length)
  const remainingByProject: Record<string, number> = {}
  for (const q of rest) remainingByProject[q.project] = (remainingByProject[q.project] ?? 0) + 1
  return { picked, remainingByProject }
}
