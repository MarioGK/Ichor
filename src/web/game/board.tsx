import { reviewed } from "../../quest-confirmation.ts"
/**
 * Forged Quest Board & Command View for a God (Round 2).
 * Entry module composing src/web/game/board/* modules and re-exporting
 * the full public board API.
 */
import boardCss from "./board.css" with { type: "text" }
import heroesCss from "./heroes.css" with { type: "text" }
import trophiesCss from "./trophies.css" with { type: "text" }
import { memo, startTransition, useCallback, useEffect, useId, useMemo, useRef, useState, useTransition, type ReactNode } from "react"
import { isOwner } from "../../rights.ts"
import { shownQuestions, type Usual } from "../../status.ts"
import { dueCount } from "../../todowords.ts"
import type { Leader, Message, Project, Quest, Routine, Server, Settings, Task, Todo, User } from "../../types.ts"
import { liveCounts, type Counts } from "../counts.ts"
import { feel } from "../effects/feel.ts"
import { loadOlderQuests, order, useAllTasks, useLiveSlice, useMoreQuests, useOwner, type State } from "../live.ts"
import { questHref } from "../places.ts"
import { TodoTab, wakeTodoTitle } from "../todo.tsx"
import { go, Icon, questPath, span, Tile } from "../ui.tsx"
import { useGlide } from "./glide.ts"
import { useLocalViewMotion } from "./local-view-motion.ts"
import { Leaders } from "./heroes.tsx"
import { Button, Empty, Glyph, KeysHelp, Tabs, TipAnnouncer, useClock, useSlowClock } from "./kit.tsx"
import { TrophyHall } from "./trophies.tsx"
import { BoardCommandHead, BoardReposBar, TelemetryLine, type FilterTab } from "./board/filters.tsx"
import type { StateFilter } from "./board/model.ts"
import { WorkspacePrioritiesView } from "./board/priorities.tsx"
import { WorkspaceProgress } from "./board/progress.tsx"
import { QuestCardView } from "./board/quest-card.tsx"
import { classifyStuckRecovery } from "./board/reviews.ts"
import {
  LiveTodaySection,
  NeedsSection,
  OlderDoneSection,
  RunningSection,
  SuggestionsSection,
  WaitingSection,
} from "./board/sections.tsx"
import { useBoardData } from "./board/use-board-data.ts"
import { useQuestChangeMarks } from "./board/use-board-effects.ts"
import { useBoardKeys } from "./board/use-board-keys.ts"

export { questPath }
export { GoLiveCard } from "./golive.tsx"
export { angelWords } from "./board/art.tsx"
export {
  buildChainGroups,
  computeBoardTelemetry,
  formatAboutEta,
  questProgress,
  questToGlance,
  splitDoneQuests,
  toneFor,
  type BoardTelemetry,
  type StateFilter,
  type TelemetryItem,
  type WaitChainGroup,
} from "./board/model.ts"
export { QuestCard, QuestCardView, type QuestCardViewProps } from "./board/quest-card.tsx"
export { SuggestionCard, SuggestionCardView, type SuggestionCardViewProps } from "./board/suggestion.tsx"
export {
  importantQuests,
  WorkspacePriorities,
  WorkspacePrioritiesView,
  type PriorityQuestEntry,
  type WorkspacePrioritiesProps,
  type WorkspacePrioritiesViewProps,
} from "./board/priorities.tsx"
export {
  releasePolicyLabel,
  workspaceGrowth,
  workspaceLevel,
  WorkspaceProgress,
  WorkspaceReviewsList,
  type WorkspaceGrowthInfo,
  type WorkspaceProgressProps,
  type WorkspaceSpecialty,
} from "./board/progress.tsx"
export {
  classifyStuckRecovery,
  summarizeReviews,
  workspaceReviews,
  type StuckRecoveryKind,
  type WorkspaceReview,
  type WorkspaceReviewState,
} from "./board/reviews.ts"

const DONE_PAGE = 6
const EMPTY_TASKS: Task[] = []
const EMPTY_MESSAGES: Message[] = []

export const BOARD_TABS = [
  { id: "board", label: "Quests" },
  { id: "todo", label: "To-do" },
  { id: "leaders", label: "Heroes" },
  { id: "trophies", label: "Trophies" },
] as const

export function OpenNotesSection({
  notes,
  projects,
  users,
  todos,
  me,
  now: overrideNow,
}: {
  notes: readonly Message[]
  projects?: readonly Project[]
  users?: readonly User[]
  todos?: readonly Todo[]
  me?: User
  now?: number
}) {
  const now = useClock(overrideNow)
  if (!notes.length) return null

  return (
    <section className="gb-section open-notes-section" aria-label="Open notes">
      <div className="gb-section-head">
        <h2 className="gb-section-title">
          <span>Open notes</span>
          <span className="gb-ftab-n">{notes.length}</span>
        </h2>
      </div>
      <ul className="gb-notes open-notes">
        {notes.map(m => {
          const proj = projects?.find(p => p.id === m.project)
          const fromProject = projects?.find(p => p.id === m.by)
          const user = users?.find(u => u.id === m.by)
          const who = m.todo
            ? "Ichor"
            : fromProject
              ? `The God of ${fromProject.name}`
              : !m.by || m.by === me?.id
                ? "You"
                : user?.name ?? "Somebody"
          const reading = !!proj?.reading?.includes(m.id)
          const state = reading ? "reading" : m.state === "failed" ? "failed" : "waiting"
          const label = reading ? "The God is reading" : m.state === "failed" ? "Not answered" : "Waits"
          const to = `w/${m.project}/chat/${m.id}`
          const text = m.todo ? `Due: ${wakeTodoTitle(m, todos)}` : (m.text.trim() || (m.cites?.length ? "Cited a passage" : "Attached a file"))
          return (
            <li key={m.id}>
              <a className="gb-note open-note" href={`#${to}`} data-state={state}>
                <header className="gb-note-head">
                  <b>{who}</b>
                  <small className="gb-age" style={{ marginLeft: "auto" }}>{span(Math.max(0, now - m.at))} ago</small>
                </header>
                <p className="gb-note-text">{text}</p>
                <small className="gb-note-state" data-state={state}>{label}</small>
              </a>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

export type QuestsViewProps = {
  quests: Quest[]
  allQuests?: Quest[]
  tasks: Task[]
  leaders?: Leader[]
  projects?: Project[]
  servers?: Server[]
  notes: Message[]
  todos?: Todo[]
  messages?: Message[]
  suggestions?: Message[]
  routines?: Routine[]
  settings?: Settings
  counts?: Counts
  users?: User[]
  me?: User
  chosen: string
  guest?: boolean
  project?: Project
  connected?: boolean
  wrong?: string
  initialDoneOpen?: boolean
  initialAllDone?: boolean
  now?: number
  onHistory?: () => void
  onOpenQuest?: (q: Quest) => void
  onGo?: (to: string) => void
  onSuggest?: (id: string, what: "do" | "no") => boolean
  onAnswer?: (questId: string, questionId: string, text: string) => boolean
  tell?: (id: string, what: string, text?: string) => boolean
  renderCard?: (q: Quest, ctx: { project?: Project; usualMap?: Usual; titleOf: (n: number) => string | undefined }) => ReactNode
}

export const QuestsView = memo(function QuestsView({
  quests,
  allQuests,
  tasks,
  leaders,
  projects,
  servers = [],
  notes,
  todos,
  messages,
  suggestions = [],
  routines,
  settings,
  counts: countsProp,
  users,
  me,
  chosen,
  guest,
  project,
  connected = true,
  wrong,
  initialDoneOpen,
  initialAllDone,
  now: overrideNow,
  onHistory,
  onOpenQuest,
  onGo,
  onSuggest,
  onAnswer,
  tell,
  renderCard,
}: QuestsViewProps) {
  const owner = !guest
  const isOwnerHere = useOwner()
  const refNow = useSlowClock(overrideNow)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const deckRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState("")
  const [stateFilter, setStateFilter] = useState<StateFilter>("all")
  const [leaderFilter, setLeaderFilter] = useState<string>("all")
  const [repoFilter, setRepoFilter] = useState<string>("all")
  const [selectedId, setSelectedId] = useState<string | undefined>(chosen || undefined)

  useEffect(() => { setRepoFilter("all") }, [project?.id])

  const switchStateFilter = useCallback((next: StateFilter) => startTransition(() => setStateFilter(next)), [])
  const switchLeaderFilter = useCallback((next: string) => setLeaderFilter(next), [])
  const switchRepoFilter = useCallback((next: string) => startTransition(() => setRepoFilter(next)), [])
  const resetFilters = useCallback(() => startTransition(() => {
    setQuery("")
    setStateFilter("all")
    setLeaderFilter("all")
    setRepoFilter("all")
  }), [])

  const data = useBoardData({
    quests, allQuests, tasks, leaders, projects, servers, notes, messages, suggestions,
    routines, settings, countsProp, users, me, guest, owner, isOwnerHere, project,
    overrideNow, refNow, query, stateFilter, leaderFilter, repoFilter,
  })
  const { changedIds, partDoneIds, justLiveIds } = useQuestChangeMarks(quests, data.tasksByQuest, data.projectById)
  useGlide(deckRef, data.groupOf)
  useLocalViewMotion({
    scope: `board-filters:${project?.id ?? "all"}`,
    key: stateFilter,
    order: ["all", "you", "run", "wait", "done"],
    selected: () => rootRef.current?.querySelector<HTMLElement>(`.gb-ftab[data-group="${CSS.escape(stateFilter)}"]`) ?? null,
    content: () => deckRef.current ?? rootRef.current?.querySelector<HTMLElement>(".gb-deck, .gk-empty") ?? null,
  })

  const chosenInOlderDone = !!chosen && data.olderDone.some(q => q.id === chosen)
  const [doneOpen, setDoneOpen] = useState(() => !!(initialDoneOpen || chosenInOlderDone))
  const [allDone, setAllDone] = useState(() => !!initialAllDone)
  useEffect(() => { if (chosenInOlderDone) setDoneOpen(true) }, [chosenInOlderDone, chosen])

  const moreFromStore = useMoreQuests(project?.id)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const handleLoadOlder = useCallback(() => {
    if (loadingOlder) return
    setLoadingOlder(true)
    void loadOlderQuests({ project: project?.id }).finally(() => setLoadingOlder(false))
  }, [loadingOlder, project?.id])

  const showDoneMatches = stateFilter === "done" || (!!data.qNorm && data.olderDone.length > 0)
  const effectiveDoneOpen = doneOpen || showDoneMatches
  const showAllDone = allDone || stateFilter === "done" || data.olderDone.slice(DONE_PAGE).some(q => q.id === chosen)
  const visibleOlderDone = effectiveDoneOpen ? (showAllDone ? data.olderDone : data.olderDone.slice(0, DONE_PAGE)) : []
  const hiddenOlderDone = effectiveDoneOpen ? Math.max(0, data.olderDone.length - visibleOlderDone.length) : 0

  const navigableQuests = useMemo(() => {
    const list: Quest[] = [...data.filtered.you, ...data.filtered.run]
    for (const g of data.waitGroups) list.push(...(g.kind === "chain" ? g.quests : [g.quest]))
    list.push(...data.todayWins, ...visibleOlderDone)
    return list
  }, [data.filtered.you, data.filtered.run, data.waitGroups, data.todayWins, visibleOlderDone])

  const openQuest = useCallback((q: Quest) => {
    if (!owner) return
    if (onOpenQuest) onOpenQuest(q)
    else go(questPath(q))
  }, [owner, onOpenQuest])

  useBoardKeys({
    enabled: quests.length > 0, owner, navigableQuests, selectedId, setSelectedId,
    searchInputRef, openQuest, switchStateFilter,
  })

  const handleTell = useCallback(
    (id: string, what: string, text?: string) => {
      if (tell) return tell(id, what, text)
      const q = quests.find(item => item.id === id)
      return !!q && order("quest", { id, what, text, ...reviewed(q, data.projectById.get(q.project)) })
    },
    [tell, quests, data.projectById],
  )
  const handleSelectQuest = useCallback((item: Quest) => setSelectedId(item.id), [])
  const handleAnswerQuest = useCallback(
    (questId: string, questionId: string, text: string) =>
      onAnswer ? onAnswer(questId, questionId, text) : order("answer", { quest: questId, question: questionId, text }),
    [onAnswer],
  )

  const canSeePrivate = owner && !!me && isOwner(me)
  const rowNode = (q: Quest) => {
    const p = data.projectById.get(q.project)
    const titleOf = data.titleOfByProject.get(q.project)
    const usualMap = data.usualByProject.get(q.project)
    if (renderCard) return renderCard(q, { project: p, usualMap, titleOf: titleOf ?? (() => undefined) })
    const deliveryRecoveryHref = canSeePrivate && p && !p.archived && classifyStuckRecovery(q) === "delivery"
      ? questHref({ at: "w", id: q.project }, q.id)
      : undefined
    return (
      <QuestCardView
        key={q.id}
        q={q}
        tasks={data.tasksByQuest.get(q.id) ?? EMPTY_TASKS}
        hero={q.hero ? data.leaderById.get(q.hero) : undefined}
        project={p}
        allQuests={allQuests ?? quests}
        servers={servers}
        etaModel={data.etaModelByProject.get(q.project)}
        usualMap={usualMap}
        titleOf={titleOf}
        owner={owner}
        locked={!!p?.archived}
        deliveryRecoveryHref={deliveryRecoveryHref}
        groupOverride={data.allGrouped.groupById.get(q.id)}
        activeFirst={data.activeFirst}
        precomputedStatus={data.allGrouped.statusById.get(q.id)}
        full
        expandable
        defaultExpanded={q.id === chosen || shownQuestions(q, overrideNow).length > 0}
        chosen={q.id === chosen}
        selected={q.id === selectedId}
        changed={changedIds.has(q.id)}
        partDone={partDoneIds.has(q.id)}
        connected={connected}
        wrong={wrong}
        onTell={handleTell}
        onAnswerQuest={handleAnswerQuest}
        now={overrideNow}
        onSelect={handleSelectQuest}
      />
    )
  }

  const openQuestById = useCallback((id: string) => {
    const q = quests.find(item => item.id === id)
    if (q) openQuest(q)
  }, [quests, openQuest])

  const workspaceTools = project && (
    <div className="gb-workspace-tools">
      <WorkspaceProgress project={project} quests={quests} tasks={tasks} leaders={leaders} owner={owner} />
      {canSeePrivate && (
        <WorkspacePrioritiesView
          project={project}
          quests={quests}
          tasks={tasks}
          todos={todos}
          leaders={leaders}
          servers={servers}
          connected={connected}
          me={me}
          now={overrideNow}
          collapsible
          onSelectQuest={openQuestById}
        />
      )}
      {owner && onHistory && (
        <Button kind="quiet" size="sm" feelKind={false} type="button" className="gb-history-link board-history"
          icon={<Icon name="history" size={16} />} onClick={onHistory}>
          History
        </Button>
      )}
    </div>
  )
  const manageReposHref = canSeePrivate && project ? `#w/${project.id}/setup/general` : undefined

  if (!moreFromStore && !quests.length && !notes.length && !data.otherNeeds.length && !data.openSuggestions.length) {
    return (
      <div className="gb-root board-quests">
        {workspaceTools}
        {owner && data.telemetry && <TelemetryLine telemetry={data.telemetry} />}
        {owner && data.repoOptions.length > 1 && (
          <BoardReposBar repoOptions={data.repoOptions} manageReposHref={manageReposHref} />
        )}
        <Empty title="The board is empty" text="Tell the God what you want. Each wish becomes a quest here." tone="calm" />
      </div>
    )
  }

  const youTitle = guest ? "Waits for the owner" : "Needs you"
  const youTotal = guest ? data.scope.forOwner : data.scope.needsYou
  const totalMatches = data.filtered.you.length + data.filteredOtherNeeds.length + data.filtered.run.length + data.filtered.wait.length + data.filtered.done.length
  const showSuggestions = stateFilter === "all" && !data.qNorm && data.openSuggestions.length > 0
  const showNotes = stateFilter === "all" && !data.qNorm && data.remainingNotes.length > 0
  const narrowed = !!data.qNorm || leaderFilter !== "all" || repoFilter !== "all"
  // Deferred history belongs only to All and Done. It can outlast every loaded result.
  const showHistory = (stateFilter === "all" || stateFilter === "done") && (!narrowed || data.filtered.done.length > 0)
  const deferred = showHistory ? moreFromStore : 0
  const noResults = data.isFiltered && totalMatches === 0 && !showSuggestions && !deferred
  // A single state, repository or search already has its own one-tap clear.
  const showReset = !noResults && (leaderFilter !== "all" ||
    (stateFilter !== "all" && narrowed) || (repoFilter !== "all" && !!data.qNorm))
  const hasMainCol = data.filtered.you.length > 0 || data.filteredOtherNeeds.length > 0 || showSuggestions || showNotes || data.filtered.run.length > 0
  const hasSideCol = data.waitGroups.length > 0 || data.todayWins.length > 0 || data.olderDone.length > 0 || deferred > 0
  const filterTabs: FilterTab[] = [
    { id: "all", label: "All", count: quests.length + data.otherNeeds.length + moreFromStore },
    { id: "you", label: guest ? "For owner" : "Needs you", count: youTotal, tone: youTotal > 0 ? "you" : undefined },
    { id: "run", label: "Running", count: data.scope.running, tone: data.scope.running > 0 ? "run" : undefined },
    { id: "wait", label: "Waiting", count: data.scope.waiting },
    { id: "done", label: "Done", count: data.allGrouped.buckets.done.length + moreFromStore },
  ]

  return (
    <div ref={rootRef} className="gb-root board-quests" data-guest={guest || undefined}>
      {workspaceTools}
      <BoardCommandHead
        owner={owner}
        telemetry={data.telemetry}
        summaryLine={data.summaryLine}
        filterTabs={filterTabs}
        stateFilter={stateFilter}
        query={query}
        leaderFilter={leaderFilter}
        leaderOptions={data.leaderOptions}
        repoFilter={repoFilter}
        repoOptions={data.repoOptions}
        manageReposHref={manageReposHref}
        showReset={showReset}
        searchInputRef={searchInputRef}
        onStateFilter={switchStateFilter}
        onQuery={setQuery}
        onLeaderFilter={switchLeaderFilter}
        onRepoFilter={switchRepoFilter}
        onReset={resetFilters}
      />

      {noResults ? (
        <Empty
          title="No quests match this filter"
          text="Try clearing the search text or switching back to all states."
          action={<Button kind="quiet" size="sm" onClick={resetFilters}>Show all quests</Button>}
        />
      ) : (
        <div className="gb-deck" ref={deckRef} data-split={(hasMainCol && hasSideCol) || undefined}
          data-filter={stateFilter} data-narrowed={narrowed || undefined}>
          {hasMainCol && (
            <div className="gb-col-main">
              <NeedsSection
                youTitle={youTitle}
                guest={guest}
                quests={data.filtered.you}
                otherNeeds={data.filteredOtherNeeds}
                projectById={data.projectById}
                projectName={project?.name}
                onGo={onGo}
                rowNode={rowNode}
              />
              {showSuggestions && (
                <SuggestionsSection suggestions={data.openSuggestions} projectById={data.projectById} connected={connected} onSuggest={onSuggest} />
              )}
              <RunningSection quests={data.filtered.run} rowNode={rowNode} />
              {showNotes && (
                <OpenNotesSection notes={data.remainingNotes} projects={projects ?? (project ? [project] : undefined)} users={users} todos={todos} me={me} now={overrideNow} />
              )}
            </div>
          )}

          {hasSideCol && (
            <div className="gb-col-side">
              <WaitingSection
                waitGroups={data.waitGroups}
                waitCount={data.filtered.wait.length}
                allQuests={data.questPool}
                tasksByQuest={data.tasksByQuest}
                statusById={data.allGrouped.statusById}
                projectById={data.projectById}
                activeFirst={data.activeFirst}
                owner={owner}
                locked={!!project?.archived}
                chosen={chosen}
                selectedId={selectedId}
                forceExpand={!!data.qNorm}
                tell={handleTell}
                onSelect={setSelectedId}
                rowNode={rowNode}
              />
              <LiveTodaySection
                todayWins={data.todayWins}
                projectById={data.projectById}
                owner={owner}
                chosen={chosen}
                selectedId={selectedId}
                justLiveIds={justLiveIds}
                onSelect={setSelectedId}
              />
              <OlderDoneSection
                olderDone={data.olderDone}
                hasTodayWins={data.todayWins.length > 0}
                effectiveDoneOpen={effectiveDoneOpen}
                visibleOlderDone={visibleOlderDone}
                hiddenOlderDone={hiddenOlderDone}
                moreOnServer={deferred}
                loadingMore={loadingOlder}
                onToggle={showDoneMatches ? undefined : (next, el) => { feel(next ? "open" : "close", { el }); setDoneOpen(next) }}
                onShowAll={() => setAllDone(true)}
                onLoadMore={handleLoadOlder}
                rowNode={rowNode}
              />
            </div>
          )}
        </div>
      )}
    </div>
  )
})

export type BoardProps = {
  project?: Project
  view: string
  quest: string
  live?: State
  tasks?: Task[]
  now?: number
  onGo?: (to: string) => void
}

export function Board({ project, view, quest, live: propLive, tasks: propTasks, now: propNow, onGo }: BoardProps) {
  const liveStore = useLiveSlice(s => ({
    project: s.project,
    quest: s.quest,
    leader: s.leader,
    server: s.server,
    message: s.message,
    todo: s.todo,
    routine: s.routine,
    settings: s.settings,
    user: s.user,
    me: s.me,
    state: s.state,
    wrong: s.wrong,
  }))
  const allTasksStore = useAllTasks()
  const boardPanelId = useId()
  const [, startTabTransition] = useTransition()
  const live = propLive ?? liveStore
  const allTasks = propTasks ?? allTasksStore
  const nav = onGo ?? go
  const guest = live.me?.role === "guest"
  const owner = isOwner(live.me)
  const archived = !!project?.archived
  const visibleTabs = useMemo(() => (owner ? BOARD_TABS : BOARD_TABS.filter(t => t.id !== "todo")), [owner])
  const tab = !guest && project && visibleTabs.some(t => t.id === view) ? view : "board"
  const base = `w/${project!.id}`
  const projectId = project?.id

  const allCounts = liveCounts({ ...live, task: allTasks }, allTasks, propNow)

  const notes = useMemo(() => {
    const list = live.message
      .filter(m => m.from === "you" && m.note === "open" && !m.wake && (owner || !m.todo) && m.project === projectId)
      .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    return list.length ? list : EMPTY_MESSAGES
  }, [live.message, projectId, owner])

  const dueTodosCount = useMemo(() => (!owner || !projectId ? 0 : dueCount(live.todo.filter(t => t.project === projectId))), [live.todo, owner, projectId])
  const boardTabs = useMemo(() => visibleTabs.map(t =>
    t.id === "todo" ? { ...t, count: dueTodosCount > 0 ? dueTodosCount : undefined, tone: "run" as const } : t,
  ), [visibleTabs, dueTodosCount])

  const suggestions = useMemo(() => {
    if (guest) return EMPTY_MESSAGES
    const list = live.message.filter(m => m.project === projectId && m.suggest?.state === "open").sort((a, b) => b.at - a.at)
    return list.length ? list : EMPTY_MESSAGES
  }, [live.message, guest, projectId])
  const boardQuests = useMemo(() => live.quest.filter(q => q.project === projectId), [live.quest, projectId])
  const boardLeaders = useMemo(() => (projectId ? live.leader.filter(l => l.project === projectId) : live.leader), [live.leader, projectId])
  const handleHistory = useMemo(
    () => (projectId ? () => startTabTransition(() => nav(`w/${projectId}/history`)) : undefined),
    [projectId, nav, startTabTransition],
  )
  const handleOpenQuest = useCallback((q: Quest) => nav(questPath(q)), [nav])

  return (
    <div className="gb-shell">
      <style>{boardCss}</style>
      {tab === "leaders" && <style>{heroesCss}</style>}
      {tab === "trophies" && <style>{trophiesCss}</style>}
      <header className="gb-topbar bar-top">
        <Button kind="quiet" size="sm" className="back" aria-label="Back to the God" icon={<Glyph name="back" size={16} />} onClick={() => startTabTransition(() => nav(`${base}/chat`))}>
          God
        </Button>
        {!guest && project && (
          <span className="board-brand" role="img" aria-label={project.name} title={project.name}>
            <Tile kind="workspace" id={project.id} size={24} />
          </span>
        )}
        {guest ? (
          <h2 className="gb-topbar-title">Quests</h2>
        ) : (
          <div className="gb-topbar-tabs">
            <Tabs
              items={boardTabs}
              value={tab}
              panelId={boardPanelId}
              motionScope={`board-sections:${projectId ?? "all"}`}
              onChange={id => startTabTransition(() => nav(`${base}/${id}`))}
              label="Board sections"
            />
          </div>
        )}
      </header>

      <div id={boardPanelId} className="gb-panel panel" role={!guest ? "tabpanel" : undefined} aria-label={!guest ? visibleTabs.find(t => t.id === tab)?.label : undefined}>
        {archived && (
          <div className="gb-archived archived-bar" role="status" style={{ marginBottom: 8 }}>
            <p>This workspace is archived. Nothing runs.</p>
            {!guest && (
              <Button kind="main" size="sm" onClick={() => order("project", { id: project!.id, archived: false })}>
                Bring it back
              </Button>
            )}
          </div>
        )}

        {tab === "todo" && owner && project ? <TodoTab project={project} />
          : tab === "leaders" ? <Leaders project={project!} chosen={quest} />
          : tab === "trophies" ? <TrophyHall project={project!} />
          : <QuestsView
              quests={boardQuests}
              allQuests={live.quest}
              tasks={allTasks}
              leaders={boardLeaders}
              projects={live.project}
              servers={live.server}
              notes={notes}
              todos={owner ? live.todo : undefined}
              messages={live.message}
              suggestions={suggestions}
              routines={live.routine}
              settings={live.settings[0]}
              counts={allCounts}
              users={live.user}
              me={live.me}
              chosen={quest}
              guest={guest}
              project={project}
              connected={live.state === "open"}
              wrong={live.wrong}
              now={propNow}
              onGo={nav}
              onHistory={handleHistory}
              onOpenQuest={handleOpenQuest}
            />}
      </div>

      <TipAnnouncer />
      <KeysHelp />
    </div>
  )
}

export const BoardView = Board
