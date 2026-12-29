/**
 * Derived stream/count/lookup memos for Chat, built from granular live store slices.
 */
import { useMemo } from "react"
import { freshNote } from "../../../fresh-notes.ts"
import { usual, type Usual } from "../../../status.ts"
import type { Fresh, Leader, Message as MessageDoc, Project, Quest, Routine, Settings, Task, User } from "../../../types.ts"
import { liveCounts } from "../../counts.ts"
import { isOwnMessage, firstNew, type SeenEntry } from "../../seen.ts"
import { buildChatStream } from "./stream.tsx"
import type { ActionableEntry, JumpTarget } from "./types.ts"

export function useChatStreamData(opts: {
  shownMessages: MessageDoc[]
  allQuests: Quest[]
  allProjects: Project[]
  allTasks: Task[]
  allUsers: User[]
  allLeaders: Leader[]
  allRoutines: Routine[]
  allSettings: Settings[]
  me?: User
  project: Project
  projectId: string
  projectFirst?: boolean
  projectHistoryStart?: number
  freshLines: Fresh[]
  archived: boolean
  showBefore: boolean
  activeJump?: JumpTarget
  answeredSeq: number
  guest: boolean
  owners?: ReadonlySet<string>
  revealedQuests: ReadonlySet<string>
  visitMark?: number
  visitLineKey?: string
}) {
  const {
    shownMessages,
    allQuests,
    allProjects,
    allTasks,
    allUsers,
    allLeaders,
    allRoutines,
    allSettings,
    me,
    project,
    projectId,
    projectFirst,
    projectHistoryStart,
    freshLines,
    archived,
    showBefore,
    activeJump,
    answeredSeq,
    guest,
    owners,
    revealedQuests,
    visitMark,
    visitLineKey,
  } = opts

  const data = useMemo(() => {
    const msgs = shownMessages.filter(m => m.project === projectId && !m.questChat)
    const qs = allQuests.filter(q => q.project === projectId)
    const fullIds = !projectFirst && msgs.length >= 300 ? [projectId] : []
    const historyBefore = projectHistoryStart ?? (msgs.length ? Math.min(...msgs.map(m => m.at)) : Date.now() + 1)
    const since = fullIds.length ? historyBefore : 0
    const allCounts = liveCounts({
      me,
      project: allProjects,
      quest: allQuests,
      task: allTasks,
      message: shownMessages,
      user: allUsers,
      leader: allLeaders,
      routine: allRoutines,
      settings: allSettings,
    }, allTasks)
    const chatScope = allCounts.forProject(project.id)
    const built = buildChatStream({
      messages: msgs,
      allMessages: shownMessages,
      quests: qs,
      fresh: freshLines,
      freshView: { archived, showBefore, jump: activeJump, fetched: activeJump?.seq === answeredSeq },
      projects: allProjects,
      tasks: allTasks,
      users: allUsers,
      settings: allSettings[0],
      since,
      guest,
      meId: me?.id,
      mine: owners,
      focus: activeJump?.messageId,
      revealedQuests,
      scope: chatScope,
    })
    return {
      messages: msgs,
      openNotes: msgs.filter(freshNote),
      quests: qs,
      full: fullIds,
      stream: built.stream,
      cut: built.cut,
      gold: built.gold,
      chatScope,
      historyBefore,
      hiddenBefore: !!built.cut && (built.localBefore || fullIds.length > 0),
      localBefore: built.localBefore,
      decisionJump: built.decisionJump,
    }
  }, [
    shownMessages,
    allQuests,
    allProjects,
    allTasks,
    allUsers,
    allLeaders,
    allRoutines,
    allSettings,
    me,
    project,
    projectId,
    projectFirst,
    projectHistoryStart,
    freshLines,
    archived,
    guest,
    owners?.size,
    activeJump,
    answeredSeq,
    showBefore,
    revealedQuests,
  ])

  const itemEntries = useMemo(
    () => data.stream.filter((it): it is ActionableEntry => it.kind !== "day" && it.kind !== "fresh" && it.kind !== "todo-line"),
    [data.stream],
  )
  const seenEntries = useMemo<SeenEntry[]>(() => {
    const list: SeenEntry[] = []
    for (const it of data.stream) {
      if (it.kind === "msg" || it.kind === "line") {
        if (it.message.todos?.length) continue
        list.push({ key: it.key, at: it.at, message: it.message })
      } else if (it.kind === "quest") {
        list.push({ key: it.key, at: it.at, quest: it.quest })
      }
    }
    return list
  }, [data.stream])
  const newestAt = useMemo(() => {
    let max = 0
    for (const e of seenEntries) if (Number.isFinite(e.at) && e.at > max) max = e.at
    if (max > 0) return max
    for (const m of data.messages) if (!m.todos?.length && Number.isFinite(m.at) && m.at > max) max = m.at
    for (const q of data.quests) if (q.at !== undefined && Number.isFinite(q.at) && q.at > max) max = q.at
    return max
  }, [seenEntries, data.messages, data.quests])
  const newestNonOwnAt = useMemo(() => {
    let max = 0
    for (const e of seenEntries) {
      if (!Number.isFinite(e.at) || e.at <= max) continue
      if (e.message && isOwnMessage(me, e.message, allUsers)) continue
      max = e.at
    }
    return max
  }, [seenEntries, me, allUsers])
  const visitNew = useMemo(
    () => (visitMark !== undefined && visitLineKey ? firstNew(seenEntries, visitMark, me, allUsers) : undefined),
    [seenEntries, visitMark, visitLineKey, me, allUsers],
  )

  const projectById = useMemo(() => new Map(allProjects.map(p => [p.id, p])), [allProjects])
  const tasksByQuest = useMemo(() => {
    const m = new Map<string, Task[]>()
    for (const t of allTasks) {
      let arr = m.get(t.quest)
      if (!arr) m.set(t.quest, arr = [])
      arr.push(t)
    }
    return m
  }, [allTasks])
  const titleByProject = useMemo(() => {
    const byP = new Map<string, Map<number, string>>()
    for (const q of allQuests) {
      if (q.n === undefined) continue
      let m = byP.get(q.project)
      if (!m) byP.set(q.project, m = new Map())
      m.set(q.n, q.title)
    }
    return byP
  }, [allQuests])
  const titleOfByProject = useMemo(() => {
    const fns = new Map<string, (n: number) => string | undefined>()
    for (const [pid, m] of titleByProject) fns.set(pid, n => m.get(n))
    return fns
  }, [titleByProject])
  const usualByProject = useMemo(() => {
    if (guest) return new Map<string, Usual>()
    const pids = new Set(data.quests.map(q => q.project))
    const m = new Map<string, Usual>()
    for (const pid of pids) m.set(pid, usual(allQuests, allTasks, pid, { live: !!projectById.get(pid)?.live }))
    return m
  }, [guest, data.quests, allQuests, allTasks, projectById])

  return {
    ...data,
    itemEntries,
    seenEntries,
    newestAt,
    newestNonOwnAt,
    visitNew,
    projectById,
    tasksByQuest,
    titleByProject,
    titleOfByProject,
    usualByProject,
  }
}
