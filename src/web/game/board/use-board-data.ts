/**
 * Memoized derived data, grouping, filtering, chain building, and telemetry for QuestsView.
 */
import { useMemo } from "react"
import { overAt } from "../../../clock.ts"
import { isMultiRepo, projectRepos, questTouchedRepos } from "../../../repos.ts"
import { isOwner } from "../../../rights.ts"
import { say, usual, type Status, type StatusGroup, type Usual } from "../../../status.ts"
import type {
  Leader,
  Message,
  Project,
  Quest,
  Routine,
  Server,
  Settings,
  Task,
  User,
} from "../../../types.ts"
import { counts, type Counts } from "../../counts.ts"
import { etaModel, type EtaModel } from "../glance.ts"
import {
  buildChainGroups,
  buildSummarySentence,
  compareWaiting,
  computeBoardTelemetry,
  isFirstActive,
  isMovedUpActive,
  resolveActiveFirst,
  splitDoneQuests,
  type StateFilter,
} from "./model.ts"

export type UseBoardDataInput = {
  quests: Quest[]
  allQuests?: Quest[]
  tasks: Task[]
  leaders?: readonly Leader[]
  projects?: readonly Project[]
  servers: readonly Server[]
  notes: readonly Message[]
  messages?: readonly Message[]
  suggestions: readonly Message[]
  routines?: readonly Routine[]
  settings?: Settings
  countsProp?: Counts
  users?: readonly User[]
  me?: User
  guest?: boolean
  owner: boolean
  isOwnerHere: boolean
  project?: Project
  overrideNow?: number
  refNow: number
  query: string
  stateFilter: StateFilter
  leaderFilter: string
  repoFilter?: string
}

export function useBoardData(input: UseBoardDataInput) {
  const {
    quests,
    allQuests,
    tasks,
    leaders,
    projects,
    servers,
    notes,
    messages,
    suggestions,
    routines,
    settings,
    countsProp,
    users,
    me,
    guest,
    owner,
    isOwnerHere,
    project,
    overrideNow,
    refNow,
    query,
    stateFilter,
    leaderFilter,
    repoFilter = "all",
  } = input

  const projectById = useMemo(() => {
    const m = new Map<string, Project>()
    if (project) m.set(project.id, project)
    for (const p of projects ?? []) m.set(p.id, p)
    return m
  }, [project, projects])

  const leaderById = useMemo(() => new Map((leaders ?? []).map(l => [l.id, l])), [leaders])

  const tasksByQuest = useMemo(() => {
    const m = new Map<string, Task[]>()
    for (const t of tasks) {
      let arr = m.get(t.quest)
      if (!arr) m.set(t.quest, arr = [])
      arr.push(t)
    }
    return m
  }, [tasks])

  const titleByProject = useMemo(() => {
    const byP = new Map<string, Map<number, string>>()
    for (const q of allQuests ?? quests) {
      if (q.n === undefined) continue
      let m = byP.get(q.project)
      if (!m) byP.set(q.project, m = new Map())
      m.set(q.n, q.title)
    }
    return byP
  }, [allQuests, quests])

  const titleOfByProject = useMemo(() => {
    const fns = new Map<string, (n: number) => string | undefined>()
    for (const [pid, m] of titleByProject) fns.set(pid, n => m.get(n))
    return fns
  }, [titleByProject])

  const usualByProject = useMemo(() => {
    if (guest) return new Map<string, Usual>()
    const source = allQuests ?? quests
    const pids = new Set(quests.map(q => q.project))
    if (project) pids.add(project.id)
    const m = new Map<string, Usual>()
    for (const pid of pids) {
      const p = projectById.get(pid) ?? (project?.id === pid ? project : undefined)
      m.set(pid, usual(source, tasks, pid, { live: !!p?.live }))
    }
    return m
  }, [guest, allQuests, quests, tasks, project, projectById])

  const etaModelByProject = useMemo(() => {
    if (guest) return new Map<string, EtaModel>()
    const source = allQuests ?? quests
    const pids = new Set(quests.map(q => q.project))
    if (project) pids.add(project.id)
    const m = new Map<string, EtaModel>()
    for (const pid of pids) {
      const fromUsual = usualByProject.get(pid)?.forecast?.model
      m.set(pid, fromUsual ?? etaModel(source, tasks, pid, tasksByQuest))
    }
    return m
  }, [guest, allQuests, quests, tasks, tasksByQuest, project, usualByProject])

  const openSuggestions = useMemo(
    () => (guest || !isOwnerHere ? [] : suggestions.filter(m => m.suggest?.state === "open")),
    [guest, isOwnerHere, suggestions],
  )

  const archivedProjects = useMemo(() => {
    const s = new Set<string>()
    for (const p of projectById.values()) if (p.archived) s.add(p.id)
    return s
  }, [projectById])

  const questPool = allQuests ?? quests
  const activeFirst = useMemo(
    () => (owner ? resolveActiveFirst(questPool, archivedProjects) : undefined),
    [owner, questPool, archivedProjects],
  )

  const allCounts = useMemo(() => {
    if (countsProp) return countsProp
    const projList = projects ?? (project ? [project] : [])
    const viewerOwner = me ? isOwner(me) : !guest
    const viewerMember = !guest && !viewerOwner ? me?.id : undefined
    return counts({
      projects: projList,
      quests: allQuests ?? quests,
      tasks,
      messages: messages ?? notes,
      users: users ?? (me ? [me] : []),
      leaders,
      routines,
      settings,
      guest,
      owner: viewerOwner,
      ...(viewerMember ? { member: viewerMember } : {}),
      now: refNow,
    })
  }, [countsProp, projects, project, allQuests, quests, tasks, messages, notes, users, me, leaders, routines, settings, guest, refNow])

  const scope = useMemo(() => (project ? allCounts.forProject(project.id) : allCounts.all), [allCounts, project])
  const otherNeeds = useMemo(() => (guest ? [] : scope.otherNeeds), [guest, scope.otherNeeds])

  const remainingNotes = useMemo(() => {
    if (!otherNeeds.length) return notes
    const unreadIds = new Set(otherNeeds.filter(n => n.kind === "unread" && n.key.startsWith("note:")).map(n => n.key.slice(5)))
    return unreadIds.size ? notes.filter(m => !unreadIds.has(m.id)) : notes
  }, [notes, otherNeeds])

  const allGrouped = useMemo(() => {
    const latest = (a: Quest, b: Quest) => (b.n ?? 0) - (a.n ?? 0)
    const doneNewest = (a: Quest, b: Quest) => (overAt(b) ?? b.at ?? 0) - (overAt(a) ?? a.at ?? 0) || (b.n ?? 0) - (a.n ?? 0)
    const buckets: Record<StatusGroup, Quest[]> = { you: [], run: [], wait: [], done: [] }
    const statusById = new Map<string, Status>()
    const groupById = new Map<string, StatusGroup>()
    for (const q of quests) {
      const p = projectById.get(q.project)
      const tMap = titleByProject.get(q.project)
      const canAct = owner && !p?.archived
      const qFirst = isFirstActive(q, canAct, activeFirst, questPool)
      const qMoved = isMovedUpActive(q, canAct, activeFirst, questPool)
      const effQ = (q.first && !qFirst) || (q.firstFor !== undefined && !qMoved)
        ? { ...q, first: undefined, firstFor: undefined }
        : q
      const st = say(effQ, tasksByQuest.get(q.id) ?? [], {
        guest: !!guest,
        ask: p ? p.push === "ask" : undefined,
        live: !!p?.live,
        archived: !!p?.archived,
        title: tMap ? n => tMap.get(n) : undefined,
        now: overrideNow,
      })
      const group: StatusGroup = allCounts.questGroup.get(q.id) ?? (q.state === "delivered" || q.state === "stopped" ? "done" : "wait")
      statusById.set(q.id, st)
      groupById.set(q.id, group)
      buckets[group].push(q)
    }
    buckets.you.sort(latest)
    buckets.run.sort(latest)
    buckets.wait.sort((a, b) => compareWaiting(a, b, owner, activeFirst, questPool))
    buckets.done.sort(doneNewest)
    return { buckets, statusById, groupById }
  }, [quests, projectById, titleByProject, tasksByQuest, guest, owner, activeFirst, questPool, overrideNow, allCounts.questGroup])

  const telemetry = useMemo(() => {
    if (guest) return undefined
    const scopedQuests = project ? quests.filter(q => q.project === project.id) : quests
    return computeBoardTelemetry({
      quests: scopedQuests,
      tasksByQuest,
      project,
      projectById,
      notes,
      usualMap: project ? usualByProject.get(project.id) : undefined,
      model: project ? etaModelByProject.get(project.id) : undefined,
      agents: scope.agents,
      runningQuests: scope.runningQuests,
      routines,
      now: refNow,
    })
  }, [guest, quests, tasksByQuest, project, projectById, notes, usualByProject, etaModelByProject, scope.agents, scope.runningQuests, routines, refNow])

  const leaderOptions = useMemo(() => {
    if (guest) return []
    const map = new Map<string, number>()
    let unassigned = 0
    for (const q of quests) {
      if (q.hero) map.set(q.hero, (map.get(q.hero) ?? 0) + 1)
      else unassigned++
    }
    const items = [...map.entries()]
      .map(([id, count]) => ({ id, name: leaderById.get(id)?.name ?? id, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    if (unassigned > 0) items.push({ id: "__none__", name: "Unassigned", count: unassigned })
    return items
  }, [guest, quests, leaderById])

  const repoOptions = useMemo(() => {
    if (guest || !owner || !project || !isMultiRepo(project)) return []
    const repos = projectRepos(project)
    const countsByRepo = new Map<string, number>()
    for (const q of quests) {
      const qTasks = tasksByQuest.get(q.id) ?? []
      for (const r of questTouchedRepos(project, qTasks, q)) {
        countsByRepo.set(r.id, (countsByRepo.get(r.id) ?? 0) + 1)
      }
    }
    return repos.map(r => ({
      id: r.id,
      name: r.name,
      branch: r.branch,
      primary: r.primary,
      count: countsByRepo.get(r.id) ?? 0,
    }))
  }, [guest, owner, project, quests, tasksByQuest])

  const qNorm = query.trim().toLowerCase()
  const isFiltered = !!qNorm || stateFilter !== "all" || leaderFilter !== "all" || repoFilter !== "all"

  const filtered = useMemo(() => {
    const matches = (q: Quest, group: StatusGroup) => {
      if (stateFilter !== "all" && group !== stateFilter) return false
      if (owner && leaderFilter !== "all") {
        if (leaderFilter === "__none__") { if (q.hero) return false }
        else if (q.hero !== leaderFilter) return false
      }
      const p = projectById.get(q.project)
      const qTasks = tasksByQuest.get(q.id) ?? []
      const touched = owner && p && isMultiRepo(p) ? questTouchedRepos(p, qTasks, q) : undefined
      if (owner && repoFilter !== "all" && touched) {
        if (!touched.some(r => r.id === repoFilter)) return false
      }
      if (!qNorm) return true
      const st = allGrouped.statusById.get(q.id)
      const heroName = owner && q.hero ? leaderById.get(q.hero)?.name ?? "" : ""
      const repoNames = touched ? touched.map(r => `${r.name} ${r.id}`).join(" ") : ""
      return [`#${q.n}`, `quest ${q.n}`, q.title, q.goal, q.state, st?.now ?? "", st?.next ?? "", heroName, repoNames].join(" ").toLowerCase().includes(qNorm)
    }
    const pick = (g: StatusGroup) => allGrouped.buckets[g].filter(q => matches(q, g))
    return { you: pick("you"), run: pick("run"), wait: pick("wait"), done: pick("done") }
  }, [allGrouped.buckets, allGrouped.statusById, leaderById, projectById, tasksByQuest, stateFilter, owner, leaderFilter, repoFilter, qNorm])

  const groupOf = useMemo(
    () => new Map(Object.entries(allGrouped.buckets).flatMap(([g, list]) => list.map(q => [q.id, g] as const))),
    [allGrouped.buckets],
  )

  const waitGroups = useMemo(
    () => buildChainGroups(filtered.wait, questPool, { owner, archived: archivedProjects }),
    [filtered.wait, questPool, owner, archivedProjects],
  )
  const { todayWins, olderDone } = useMemo(() => splitDoneQuests(filtered.done, refNow), [filtered.done, refNow])

  const filteredOtherNeeds = useMemo(() => {
    if (guest || (stateFilter !== "all" && stateFilter !== "you") || leaderFilter !== "all" || repoFilter !== "all") return []
    return qNorm ? otherNeeds.filter(n => `${n.title} ${n.body}`.toLowerCase().includes(qNorm)) : otherNeeds
  }, [guest, stateFilter, leaderFilter, repoFilter, qNorm, otherNeeds])

  const summaryLine = useMemo(() => buildSummarySentence({
    nextLive: !guest && owner && isOwner(me) ? telemetry?.nextLive : undefined,
    guest,
  }), [guest, owner, me, telemetry?.nextLive])

  return {
    projectById,
    leaderById,
    tasksByQuest,
    titleByProject,
    titleOfByProject,
    usualByProject,
    etaModelByProject,
    openSuggestions,
    questPool,
    activeFirst,
    scope,
    otherNeeds,
    remainingNotes,
    allGrouped,
    telemetry,
    leaderOptions,
    repoOptions,
    qNorm,
    isFiltered,
    filtered,
    groupOf,
    waitGroups,
    todayWins,
    olderDone,
    filteredOtherNeeds,
    summaryLine,
  }
}
