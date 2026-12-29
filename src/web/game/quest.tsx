import { reviewed } from "../../quest-confirmation.ts"
/**
 * Game-HUD Quest Page entry & barrel (src/web/game/quest.tsx).
 * Split into focused modules under ./quest/* while keeping all public exports intact
 * and route CSS deferred inside this lazy chunk (checked by deploy/tests/route-styles.ts).
 */
import { releaseMove } from "../../notice.ts"
import agentCss from "../agent.css" with { type: "text" }
import questCss from "./quest.css" with { type: "text" }
import attributionCss from "./quest/attribution.css" with { type: "text" }
import deadlineCss from "./quest/deadline.css" with { type: "text" }
import fightCss from "./fight.css" with { type: "text" }
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react"
import { pickFirst } from "../../first.ts"
import { buildTimeline, type TimelineItem } from "../../quest-timeline.ts"
import { snippet } from "../../reply.ts"
import { can, isOwner } from "../../rights.ts"
import { eta, lookOnly, say, shownQuestions, steps, usual } from "../../status.ts"
import type { Media, Message, Project, Tavern } from "../../types.ts"
import { fetchQuestSummary, getQuestSummary } from "../changes/cache-store.ts"
import { CiteGoneBanner, type CiteOpenRequest, type CiteTarget } from "../cite.tsx"
import { useKeptText } from "../kept-text.ts"
import {
  liveSnapshot,
  loadOlderQuests,
  loadQuestById,
  order,
  useAllTasks,
  useConnectionState,
  useLeader,
  useLiveStore,
  useProject,
  useProjectArchived,
  useQuests,
  useRole,
  useServers,
  useShallow,
  useTasks,
  useUsers,
} from "../live.ts"
import { OLDER_QUESTS_MAX } from "../../quest-window.ts"
import { markQuest } from "../mark-quest.ts"
import { useLimitNames } from "../model-places.tsx"
import { agentsHref, changesHref, makePlacer, proofHref, questHref, type PlaceFn, type PlaceScope } from "../places.ts"
import { isBehind } from "../promises.tsx"
import { ProofList } from "../proof.tsx"
import { questAdditions, questScope } from "../quest.tsx"
import type { ReportFolds } from "../report-body.tsx"
import type { TaskChangeCount } from "../tasks.tsx"
import { go, isShortCheck, mark, over, questPath, WorkspaceLogo } from "../ui.tsx"
import { extractJudgeRounds, otherShots, shouldShowJudgeFight, type FightCiteOpen, type TryTarget } from "./fight.tsx"
import { modelFromMove, questGlance } from "./glance.ts"
// Keep GoLiveCard referenced here (deploy/tests/golive-card.ts checks this file).
export { GoLiveCard } from "./golive.tsx"
import { Button, Empty, formatMs, Glyph, pushToast, useClock, useSlowClock } from "./kit.tsx"
import { later } from "./later.tsx"
import { resolveTabPanel, switchFeedback, useLocalViewMotion } from "./local-view-motion.ts"
import { questNotes } from "./notes.tsx"
import { QuestChat, questChatHref } from "./quest-chat.tsx"
import { useJumpSeq } from "./search-state.ts"
import { RecentMilestones } from "./quest/journey.tsx"
import { QuestActiveView } from "./quest/active.tsx"
import {
  angelWords,
  DETAIL_TARGETS,
  parseNoteTarget,
  parseTaskTarget,
  QUEST_TABS,
  questHasLocalPaths,
  synthQuestAgents,
  tabForTarget,
  type QuestPageViewProps,
  type QuestTab,
} from "./quest/helpers.ts"
import { buildDevChips } from "./quest/pulse.tsx"
import { QuestAskedSection, QuestDevDetailsSection, QuestPlanSection } from "./quest/sections.tsx"
import { QuestNonQuestTab, QuestSubHeader, QuestTabsBar } from "./quest/tabs.tsx"
import { useQuestNavigation } from "./quest/use-quest-navigation.ts"
import { QuestVictoryView } from "./quest/victory.tsx"
import { useQuestWatch } from "./quest/watch.tsx"
import type { Move, Tone } from "./types.ts"

const NARROW = "(max-width: 1180px)"
const ReleaseGoal = later(async () => (await import("./release-goal.tsx")).ReleaseGoal, "div")
const useNarrow = () => useSyncExternalStore(
  fn => { const m = matchMedia(NARROW); m.addEventListener("change", fn); return () => m.removeEventListener("change", fn) },
  () => matchMedia(NARROW).matches,
  () => false,
)

const EMPTY_MESSAGES: Message[] = []
const EMPTY_NOTES: Tavern[] = []
const EMPTY_MEDIA: Media[] = []

export function QuestPageView({
  q, questId, tasks, quests: allQuests, allTasks, messages, servers, hero, project, leaders, users, media, notes, me,
  usualMap, titleOf, laterQuest, locked, guest, glance: providedGlance, backTo, backLabel, backShort, target,
  jumpSeq = 0, now: overrideNow, connected = true, reconnectKey = 0, wrong, tell, onAnswer, onBack, onRestore, onGo,
  openProofKeys, proofOutputs, agents, loadAgents, changedFiles, questChanges, taskCounts, changesLoad, changesInitial, loadingQuest,
}: QuestPageViewProps) {
  const clockNow = useClock(overrideNow ?? (q && over(q) ? (q.ended ?? q.at) : undefined))
  const etaNow = useSlowClock(overrideNow ?? (q && over(q) ? (q.ended ?? q.at) : undefined))
  const headingRef = useRef<HTMLHeadingElement>(null)
  const mainRef = useRef<HTMLElement>(null)
  const tabRefs = useRef<Partial<Record<QuestTab, HTMLButtonElement | null>>>({})
  const reportFolds = useRef<ReportFolds>(new Map())
  const tabBaseId = useId()
  const panelId = `${tabBaseId}-panel`
  const [isPending, startTransition] = useTransition()
  const scopeName = project?.name ?? ""
  const goBack = onBack ?? (() => go(backTo))
  const citeDisabled = Boolean(locked)
  const navigate = useCallback((href: string) => {
    const clean = href.startsWith("#") ? href.slice(1) : href
    if (onGo) onGo(clean)
    else go(clean)
  }, [onGo])

  const rounds = useMemo(() => q ? extractJudgeRounds(q) : [], [q])
  const inner = !guest && !q?.may
  const seen = (t: QuestTab) => guest || (!inner && t !== "proof") ? "quest" : t
  const routeTab: QuestTab = seen(tabForTarget(target, q, rounds.length > 0))
  const [localTab, setLocalTab] = useState<QuestTab>(routeTab)
  useEffect(() => { setLocalTab(routeTab) }, [routeTab, target, jumpSeq])
  const activeTab: QuestTab = seen(onGo ? routeTab : localTab)
  const tabs = inner ? QUEST_TABS : QUEST_TABS.filter(t => seen(t.id) === t.id)

  const initialTaskTarget = parseTaskTarget(target)
  const initialNoteTarget = parseNoteTarget(target)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(() => initialTaskTarget ?? null)
  const [showDoneMap, setShowDoneMap] = useState<boolean>(() => !!(initialTaskTarget && tasks.find(x => x.id === initialTaskTarget)?.state === "done"))
  const [planOpen, setPlanOpen] = useState<boolean>(() => q?.state === "asking" || target === "plan")
  const [planTouched, setPlanTouched] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState<boolean>(() => !!(target && (DETAIL_TARGETS.has(target) || !!initialNoteTarget)))
  const [notesOpen, setNotesOpen] = useState<boolean>(() => !!(initialNoteTarget || target === "notes"))
  const [askedOpen, setAskedOpen] = useState<boolean>(false)
  const [victoryMoreOpen, setVictoryMoreOpen] = useState<boolean>(() => !!(initialTaskTarget || initialNoteTarget || (target && target !== "result" && target !== "built" && target !== "evidence" && target !== "rounds")))
  const [workDetailsOpen, setWorkDetailsOpen] = useState(false)
  const [fightCiteOpen, setFightCiteOpen] = useState<FightCiteOpen | undefined>()
  const [proofRevealSeq, setProofRevealSeq] = useState(0)
  const [goneCite, setGoneCite] = useState<CiteTarget | undefined>()
  const [reportLookup, setReportLookup] = useState<"loading" | "retry">()
  const [activeCiteJump, setActiveCiteJump] = useState<{ seq: number; req: CiteOpenRequest } | undefined>()
  const [composerMode, setComposerMode] = useState<"change" | "add" | null>(null)
  const [pendingAdditions, setPendingAdditions] = useState<string[]>([])
  const [goLiveDraft, setGoLiveDraft] = useKeptText(`quest ${q?.id ?? ""} change`)
  const [draft, setDraft] = useKeptText(`quest ${q?.id ?? ""}`)
  const narrow = useNarrow()
  const [flashed, setFlashed] = useState<string>()
  const effectiveQuestId = q?.id ?? questId
  const canAct = !guest && !locked && !!q
  const canQuestChat = !guest && !q?.may && isOwner(me)
  const canWatch = canAct && !!me
  const canDeadline = !guest && !!q && !!me && !q.may && isOwner(me)
  const watch = useQuestWatch({
    questId: q?.id,
    meId: me?.id,
    canWatch,
    canDeadline,
    connected,
    reconnectKey,
  })
  const wantsChatTarget = target === "chat" || Boolean(target?.startsWith("chat/"))
  const chatFocus = useMemo(() => {
    if (!target?.startsWith("chat/")) return undefined
    const raw = target.slice(5).split("?", 1)[0] ?? ""
    if (!raw) return undefined
    try { return decodeURIComponent(raw) } catch { return raw }
  }, [target])
  const [localChatOpen, setLocalChatOpen] = useState<boolean>(() => canQuestChat && wantsChatTarget)
  const chatOpen = onGo ? (canQuestChat && wantsChatTarget) : (canQuestChat && localChatOpen)

  useEffect(() => {
    if (!canQuestChat) { setLocalChatOpen(false); return }
    if (wantsChatTarget) setLocalChatOpen(true)
    else if (target || onGo) setLocalChatOpen(false)
  }, [canQuestChat, wantsChatTarget, target, onGo, jumpSeq, q?.id])

  useLocalViewMotion({
    scope: `quest-tabs:${effectiveQuestId}`,
    key: activeTab,
    order: tabs.map(t => t.id),
    selected: () => tabRefs.current[activeTab] ?? null,
    content: () => {
      const selectedBtn = tabRefs.current[activeTab] ?? null
      const doc = selectedBtn?.ownerDocument ?? mainRef.current?.ownerDocument
      const explicit = doc ? doc.getElementById(panelId) : null
      return resolveTabPanel(selectedBtn?.closest<HTMLElement>('[role="tablist"]') ?? null, selectedBtn, explicit)
    },
    enabled: !!q && !guest && !(canQuestChat && chatOpen),
  })

  useEffect(() => { setPendingAdditions([]) }, [q?.id])
  useEffect(() => { if (!planTouched && q?.state === "asking") setPlanOpen(true) }, [q?.state, planTouched])
  useEffect(() => {
    if (!canAct) setComposerMode(null)
    else if (composerMode === "change" && q && !can(q, "change")) setComposerMode(null)
    else if (composerMode === "add" && q && !can(q, "say")) setComposerMode(null)
  }, [canAct, composerMode, q?.may])

  const additions = useMemo(
    () => (q && !guest ? questAdditions(q, messages, allQuests, pendingAdditions) : []),
    [q, guest, messages, allQuests, pendingAdditions],
  )
  const handleSentAddition = useCallback((text: string) => {
    setPendingAdditions(prev => (text ? [...prev, text] : prev))
  }, [])

  const { jumpTo } = useQuestNavigation({
    q, tasks, effectiveQuestId, inner, guest, canAct, target, jumpSeq, mainRef, headingRef, reportFolds,
    activeCiteJump, composerMode, selectedTaskId, setGoneCite, setReportLookup, setWorkDetailsOpen,
    setVictoryMoreOpen, setShowDoneMap, setSelectedTaskId, setPlanOpen, setPlanTouched, setAskedOpen,
    setDetailsOpen, setNotesOpen, setProofRevealSeq, setFightCiteOpen, setActiveCiteJump, setFlashed, setComposerMode,
  })

  const activeFirst = useMemo(() => (canAct && allQuests?.length ? pickFirst(allQuests) : undefined), [canAct, allQuests])
  const isFirst = !!(canAct && q && q.first && !over(q) && (!allQuests?.length || !allQuests.some(x => x.id === q.id) || activeFirst?.id === q.id))
  const isMovedUp = !!(canAct && q && q.firstFor !== undefined && !q.first && !over(q) && (!activeFirst || !allQuests?.some(x => x.id === q.id) || (activeFirst.project === q.project && activeFirst.n === q.firstFor)))
  const effectiveQ = useMemo(() => {
    if (!q) return undefined
    if ((q.first && !isFirst) || (q.firstFor !== undefined && !isMovedUp)) return { ...q, first: undefined, firstFor: undefined }
    return q
  }, [q, isFirst, isMovedUp])

  const modelNames = useLimitNames(q, canAct)
  const computed = useMemo(() => {
    if (!effectiveQ) return undefined
    const effectiveProject = locked && project ? { ...project, archived: project.archived ?? 1 } : project
    const glanceTasks = allTasks?.length
      ? (() => { const s = new Set(tasks.map(t => t.id)); return [...tasks, ...allTasks.filter(t => !s.has(t.id))] })()
      : tasks
    const glance = providedGlance ?? questGlance(effectiveQ, {
      modelNames, tasks: glanceTasks, project: effectiveProject, quests: allQuests, leaders, servers, now: clockNow, guest: !!guest,
    })
    const status = say(effectiveQ, tasks, {
      modelNames, guest: !!guest, ask: project ? project.push === "ask" : undefined, live: !!project?.live, archived: !!locked, title: titleOf, now: clockNow,
    })
    return { glance, status, stepList: steps(effectiveQ, tasks, clockNow) }
  }, [effectiveQ, tasks, allTasks, allQuests, leaders, servers, project, locked, guest, titleOf, clockNow, providedGlance, modelNames])

  const timeline = useMemo(
    () => q ? buildTimeline(q, tasks, leaders, users, hero) : { items: [], legacy: false, partial: false, undatedFound: [] },
    [q, tasks, leaders, users, hero],
  )
  const visibleNotes = useMemo(
    () => (guest || !q || !notes?.length ? [] : questNotes(notes, q.project, q.id)),
    [guest, q?.id, q?.project, notes],
  )
  const here = useMemo<PlaceScope | undefined>(() => q ? questScope(q) : undefined, [q?.project])
  const scope = inner ? here : undefined

  const knownThreads = useMemo(() => {
    if (!q) return new Map<string, string>()
    const m = new Map<string, string>()
    if (q.leader?.thread) m.set(q.leader.thread, hero ? `Leader ${hero.name}` : "Leader")
    if (q.short?.by?.thread) m.set(q.short.by.thread, q.round ? `Angel in round ${q.round}` : "Angel")
    if (q.judge?.thread) m.set(q.judge.thread, isShortCheck(q) ? "Short check" : q.round ? `Angel in round ${q.round}` : "Angel")
    for (const t of tasks) {
      if (t.run?.thread) m.set(t.run.thread, `Task ${t.n}`)
      if (t.check?.thread) m.set(t.check.thread, `Check of task ${t.n}`)
    }
    for (const a of agents ?? []) if (a.thread && !m.has(a.thread)) m.set(a.thread, a.n !== undefined ? `Task ${a.n}` : a.role)
    return m
  }, [q, tasks, hero?.name, agents])
  const knownThreadSet = useMemo(() => new Set(knownThreads.keys()), [knownThreads])
  const place = useMemo<PlaceFn | undefined>(
    () => (!q || !scope || guest ? undefined : makePlacer({ scope, questId: q.id, view: "quest", files: changedFiles, threads: knownThreads })),
    [q?.id, scope, guest, changedFiles, knownThreads],
  )

  if (!q || !computed || !here) {
    return (
      <main ref={mainRef} className="gq-page" data-missing="">
        <div className="gq-scroll">
          <div className="gq-shell">
            <div className="gq-missing-head">
              <Button kind="quiet" size="sm" icon={<Glyph name="back" size={15} />} aria-label={backLabel} onClick={goBack}>{backShort}</Button>
              {scopeName && <span className="gq-crumb">{project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={18} />}<span>{scopeName}</span></span>}
            </div>
            <div className="gq-missing-wrap">
              {goneCite && <CiteGoneBanner cite={goneCite} onClose={() => setGoneCite(undefined)} />}
              {loadingQuest ? (
                <Empty title="Loading quest…" text="Fetching this older quest from Ichor." icon={<img src={mark} alt="" width={40} height={40} />} />
              ) : (
                <Empty title="This quest is gone" text="It is not here any more. It may have been removed or belongs to another workspace."
                  icon={<img src={mark} alt="" width={40} height={40} />} action={<Button kind="main" onClick={goBack}>{backLabel}</Button>} />
              )}
            </div>
          </div>
        </div>
      </main>
    )
  }

  const { glance, status, stepList } = computed
  const isLive = q.state === "delivered"
  const isGoLive = canAct && (!q.may || !!project?.projectOwner) && q.state === "push?" && !q.wants && can(q, "push")
  const goLiveMoves: Move[] = isGoLive
    ? [
        ...(glance.you?.moves.filter(m => m.id !== "stop") ?? [releaseMove(!!project?.live)])
          .map(m => ({ ...m, say: angelWords(m.say), tip: angelWords(m.tip) })),
        ...(can(q, "change") ? [{ id: "change", say: "Change something", tip: "Tell the Leader what to adjust." }] : []),
        ...(glance.you?.moves.filter(m => m.id === "stop") ?? (can(q, "stop") ? [{ id: "stop", say: "Stop", tip: "Stop without putting the finished work live.", asksFirst: true }] : []))
          .map(m => ({ ...m, say: angelWords(m.say), tip: angelWords(m.tip) })),
      ]
    : []
  const effectiveTone: Tone = glance.you ? "you" : isLive ? "run" : glance.tone
  const showFight = !isLive && shouldShowJudgeFight(q)
  const looseShots = otherShots(q, tasks)
  const showStandaloneShots = !isLive && !showFight && looseShots.length > 0
  const hasShortJudge = !!(q.short?.by && q.short.by.thread !== q.judge?.thread)
  const hasRuns = !!(q.leader || q.judge || hasShortJudge)
  const hasLearned = !!(q.learned && (q.learned.memory.length > 0 || q.learned.skills.length > 0))
  const hasTimeline = timeline.items.length > 0 || timeline.undatedFound.length > 0 || timeline.partial
  const canStartAnyway = canAct && can(q, "anyway") && isBehind(q)
  const hasNotes = visibleNotes.length > 0
  const canPickModels = !locked && q.state !== "delivered" && q.state !== "stopped"
  const hasDevDetails = !guest && !!(canStartAnyway || canPickModels || q.why || hasRuns || q.commit || q.cleanup?.left?.length || hasLearned || q.plan?.hard !== undefined || hasTimeline || hasNotes)

  const devChips = !guest ? buildDevChips(q, tasks, stepList, glance, project, clockNow) : []
  const questEta = eta(q, tasks, usualMap, { now: etaNow, live: !!project?.live, guest, archived: locked })
  const openQuestions = (!q.may || project?.projectOwner) && q.state !== "delivered" && q.state !== "stopped" ? shownQuestions(q, clockNow) : []
  const pastQuestions = (q.questions ?? []).filter(x => x.state === "answered" || x.state === "closed")
  const questSelfHref = !guest ? `#${questPath(q)}` : undefined
  const handleAnswer = (questionId: string, text: string) =>
    !canAct ? false : onAnswer ? onAnswer(questionId, text) : order("answer", { quest: q.id, question: questionId, text })
  const showGenericYou = canAct && !!glance.you && (q.state !== "push?" || !q.may || !!project?.projectOwner) && !(openQuestions.length > 0 && !q.wants && q.state !== "asking" && q.state !== "push?" && q.state !== "stuck")

  const handleMove = (m: Move) => {
    if (!canAct) return
    if (m.target) { navigate(m.target.href); return }
    if (m.id === "change") { if (can(q, "change")) setComposerMode(cur => (cur === "change" ? null : "change")); return }
    if (m.id === "say") { if (can(q, "say")) setComposerMode(cur => (cur === "add" ? null : "add")); return }
    const modelId = modelFromMove(m.id)
    if (modelId !== undefined) { if (can(q, "model") && tell("model", modelId)) pushToast(`Switched to ${m.say}.`, { tone: "run" }); return }
    if (m.id === "push" && !can(q, "push")) return
    if (m.id === "stop" && !can(q, "stop")) return
    if (tell(m.id, status.act && status.act.what === m.id ? status.act.text : undefined)) {
      pushToast(`${m.say} sent.`, { tone: m.id === "stop" ? "bad" : "run" })
    }
  }

  const toggleDetails = (next: boolean) => startTransition(() => setDetailsOpen(next))
  const togglePlan = (next: boolean) => startTransition(() => { setPlanOpen(next); setPlanTouched(true) })
  const toggleNotes = (next: boolean) => startTransition(() => setNotesOpen(next))
  const toggleVictoryMore = (next: boolean) => startTransition(() => setVictoryMoreOpen(next))
  const selectTask = (id: string | null) => startTransition(() => setSelectedTaskId(id))
  const toggleDoneMap = () => startTransition(() => setShowDoneMap(v => !v))
  const openDetails = () => { if (isLive) toggleVictoryMore(true); jumpTo('[data-target="details"]', true) }
  const handleTry = (t: TryTarget) => { if (!t.url && t.place) pushToast(t.place, { tone: "run" }) }
  const selectPart = (taskId: string) => {
    const t = tasks.find(x => x.id === taskId)
    startTransition(() => {
      setWorkDetailsOpen(true)
      if (isLive) setVictoryMoreOpen(true)
      if (t?.state === "done" && !showDoneMap) setShowDoneMap(true)
      setSelectedTaskId(taskId)
    })
    requestAnimationFrame(() => mainRef.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(taskId)}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" }))
  }

  const qBase = `Quest ${q.n}: ${snippet(q.title, 60)}`
  const beforeWork = [q.state, q.state === "paused" ? q.before : undefined].some(x => x === "posted" || x === "planning" || x === "asking")
  const markProof = locked ? undefined : markQuest(q)
  const proofSection = !lookOnly(tasks) && (!beforeWork || !!q.proofs?.length || !!q.asked?.length) && (
    <ProofList q={q} tasks={tasks} citeDisabled={citeDisabled} citeRevealSeq={proofRevealSeq} now={clockNow} initialOpenKeys={openProofKeys} outputs={proofOutputs} onMark={markProof} />
  )
  const proofTabSection = !lookOnly(tasks) && (!beforeWork || !!q.proofs?.length || !!q.asked?.length) && (
    <ProofList q={q} tasks={tasks} citeDisabled={citeDisabled} citeRevealSeq={proofRevealSeq} now={clockNow} initialOpenKeys={openProofKeys} outputs={proofOutputs} onMark={markProof} tasksOnly />
  )
  const planSection = (
    <QuestPlanSection q={q} qBase={qBase} getsText={glance.gets} canAct={canAct} status={status} citeDisabled={citeDisabled} flashed={flashed} place={place} planOpen={planOpen} onTogglePlan={togglePlan} />
  )
  const askedSection = (
    <QuestAskedSection q={q} qBase={qBase} tasks={tasks} users={users} media={media} citeDisabled={citeDisabled} askedOpen={askedOpen} place={place} markProof={markProof} />
  )
  const devDetailsSection = hasDevDetails && (
    <QuestDevDetailsSection
      q={q} qBase={qBase} tasks={tasks} project={project} hero={hero} leaders={leaders} allQuests={allQuests} me={me} visibleNotes={visibleNotes}
      timeline={timeline} guest={guest} locked={locked} citeDisabled={citeDisabled} flashed={flashed} clockNow={clockNow} scope={scope}
      place={place} knownThreadSet={knownThreadSet} target={target} canStartAnyway={canStartAnyway} hasRuns={hasRuns}
      hasShortJudge={hasShortJudge} hasLearned={hasLearned} hasTimeline={hasTimeline} hasNotes={hasNotes}
      detailsOpen={detailsOpen} onToggleDetails={toggleDetails} notesOpen={notesOpen} onToggleNotes={toggleNotes} tell={tell}
    />
  )

  const switchTab = (next: QuestTab) => {
    if (next === activeTab) return
    switchFeedback()
    startTransition(() => {
      setLocalTab(next)
      if (next === "quest") navigate(questHref(here, q.id))
      else if (next === "agents") navigate(agentsHref(here, q.id))
      else if (next === "changes") navigate(changesHref(here, q.id, "quest"))
      else navigate(proofHref(here, q.id))
    })
  }
  const onTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = tabs.findIndex(t => t.id === activeTab)
    const nextIdx = e.key === "ArrowRight" ? (idx + 1) % tabs.length
      : e.key === "ArrowLeft" ? (idx - 1 + tabs.length) % tabs.length
      : e.key === "Home" ? 0
      : e.key === "End" ? tabs.length - 1 : -1
    if (nextIdx < 0) return
    e.preventDefault()
    const nextTab = tabs[nextIdx]!.id
    switchTab(nextTab)
    tabRefs.current[nextTab]?.focus()
  }

  const activeTabId = `${tabBaseId}-tab-${activeTab}`
  const tabsBar = !guest && (
    <QuestTabsBar tabs={tabs} activeTab={activeTab} tabBaseId={tabBaseId} panelId={panelId} tabRefs={tabRefs}
      questChanges={questChanges} isPending={isPending} onSwitchTab={switchTab} onTabKeyDown={onTabKeyDown} />
  )
  const subHeader = (
    <QuestSubHeader q={q} project={project} scopeName={scopeName} backLabel={backLabel} backShort={backShort}
      effectiveTone={effectiveTone} isLive={isLive} glanceState={glance.state} onBack={goBack} />
  )

  if (!guest && activeTab !== "quest") {
    return (
      <QuestNonQuestTab mainRef={mainRef} headingRef={headingRef} panelId={panelId} activeTabId={activeTabId} activeTab={activeTab}
        tabsBar={tabsBar} subHeader={subHeader} q={q} qBase={qBase} here={here} scope={scope} project={project} tasks={tasks} hero={hero}
        laterQuest={laterQuest} rounds={rounds} locked={locked} guest={guest} canAct={canAct} citeDisabled={citeDisabled}
        fightCiteOpen={fightCiteOpen} flashed={flashed} clockNow={clockNow} place={place} target={target} goneCite={goneCite}
        onClearGoneCite={() => setGoneCite(undefined)} proofSection={proofSection} proofTabSection={proofTabSection} proofRevealSeq={proofRevealSeq} openProofKeys={openProofKeys} proofOutputs={proofOutputs} agents={agents} loadAgents={loadAgents}
        changesLoad={changesLoad} changesInitial={changesInitial} markProof={markProof} tell={tell} onRestore={onRestore}
        navigate={navigate} onSelectTaskForQuest={selectTask} onSwitchTab={switchTab} onTry={handleTry} />
    )
  }

  const milestones = !guest && !timeline.legacy && timeline.items.length > 1
    ? <RecentMilestones items={timeline.items} start={q.at} />
    : null

  const deliveredAt = q.state === "delivered"
    ? (q.events?.reduce<number | undefined>((last, e) => (e.what === "delivered" ? e.at : last), undefined) ?? q.ended)
    : undefined
  const eligibleForGoal = !guest && !!me && !q.may && isOwner(me)
    && !q.joined && !q.reviewOnly && !q.report && !q.undo && !q.backWanted && q.state !== "stopped"
  // Mounted once per eligible quest view; endpoint enforces global owner access and clears state on 401/403/404.
  // Passes overrideNow (not frozen clockNow) so refresh scheduling stays controllable.
  const releaseGoalSection = eligibleForGoal ? (
    <ReleaseGoal
      questId={q.id}
      workspaceId={q.project}
      userId={me?.id}
      role={me?.role}
      reconnectKey={reconnectKey}
      canRead={eligibleForGoal}
      questState={q.state}
      deliveredAt={deliveredAt}
      connected={connected}
      now={overrideNow}
    />
  ) : null

  if (canQuestChat && chatOpen) {
    return (
      <QuestChat
        q={q}
        project={project}
        tasks={tasks}
        glance={glance}
        effectiveTone={effectiveTone}
        questEta={questEta}
        locked={locked}
        narrow={narrow}
        focus={chatFocus}
        jumpSeq={jumpSeq}
        onBackToQuest={() => { setLocalChatOpen(false); navigate(questHref(here, q.id)) }}
      />
    )
  }

  const openChat = canQuestChat ? () => { setLocalChatOpen(true); navigate(questChatHref(here, q.id)) } : undefined

  if (isLive) {
    return (
      <QuestVictoryView mainRef={mainRef} headingRef={headingRef} panelId={panelId} activeTabId={activeTabId} activeTab={activeTab}
        tabsBar={tabsBar} q={q} me={me} qBase={qBase} tasks={tasks} allQuests={allQuests} project={project} laterQuest={laterQuest}
        scopeName={scopeName} backLabel={backLabel} backShort={backShort} summary={q.built?.trim() || glance.gets}
        glance={glance} status={status}
        locked={locked} guest={guest} canAct={canAct} canMakeSkill={canAct && !q.may && me?.role === "owner"} citeDisabled={citeDisabled} fightCiteOpen={fightCiteOpen} flashed={flashed}
        clockNow={clockNow} place={place} scope={scope} questSelfHref={questSelfHref} connected={connected} wrong={wrong}
        goneCite={goneCite} onClearGoneCite={() => setGoneCite(undefined)} activeCiteJump={activeCiteJump} reportLookup={reportLookup}
        reportFolds={reportFolds} onRetryReport={() => { setReportLookup(undefined); if (activeCiteJump) setActiveCiteJump({ ...activeCiteJump }) }}
        additions={additions} milestones={milestones} victoryMoreOpen={victoryMoreOpen} onToggleVictoryMore={toggleVictoryMore}
        selectedTaskId={selectedTaskId} onSelectTask={selectTask} planSection={planSection} askedSection={askedSection}
        proofSection={proofSection} pastQuestions={pastQuestions} devChips={devChips} stepList={stepList} questEta={questEta}
        releaseGoalSection={releaseGoalSection} devDetailsSection={devDetailsSection} taskCounts={taskCounts} markProof={markProof} tell={tell} onAnswer={handleAnswer}
        onBack={goBack} onOpenChat={openChat} onRestore={onRestore} onOpenDetails={openDetails} onTry={handleTry} watch={watch} />
    )
  }

  return (
    <QuestActiveView mainRef={mainRef} headingRef={headingRef} panelId={panelId} activeTabId={activeTabId} activeTab={activeTab}
      tabsBar={tabsBar} q={q} me={me} qBase={qBase} tasks={tasks} allQuests={allQuests} hero={hero} project={project} laterQuest={laterQuest}
      scopeName={scopeName} backLabel={backLabel} backShort={backShort} effectiveTone={effectiveTone} glance={glance} status={status}
      milestones={milestones} stepList={stepList} questEta={questEta} devChips={devChips} isFirst={isFirst} isMovedUp={isMovedUp} isGoLive={isGoLive}
      goLiveMoves={goLiveMoves} showGenericYou={showGenericYou} showFight={showFight} showStandaloneShots={showStandaloneShots}
      looseShots={looseShots} openQuestions={openQuestions} pastQuestions={pastQuestions} questSelfHref={questSelfHref}
      locked={locked} guest={guest} canAct={canAct} narrow={narrow} connected={connected} wrong={wrong} citeDisabled={citeDisabled}
      fightCiteOpen={fightCiteOpen} activeCiteJumpSeq={activeCiteJump?.seq} flashed={flashed} clockNow={clockNow} place={place}
      scope={scope} goneCite={goneCite} onClearGoneCite={() => setGoneCite(undefined)} composerMode={composerMode}
      onComposerMode={setComposerMode} goLiveDraft={goLiveDraft} onGoLiveDraft={setGoLiveDraft} draft={draft} onDraft={setDraft}
      additions={additions} onSentAddition={handleSentAddition} planSection={planSection} askedSection={askedSection}
      proofSection={proofSection} releaseGoalSection={releaseGoalSection} devDetailsSection={devDetailsSection} workDetailsOpen={workDetailsOpen}
      selectedTaskId={selectedTaskId} onSelectTask={selectTask} showDoneMap={showDoneMap} onToggleDoneMap={toggleDoneMap}
      taskCounts={taskCounts} markProof={markProof} tell={tell} onAnswer={handleAnswer} onBack={goBack} onOpenChat={openChat} onRestore={onRestore}
      onMove={handleMove} onOpenDetails={openDetails}
      onNowSelect={d => {
        const m = /^(?:task|check)-(\d+)$/.exec(d.key)
        const task = m ? tasks.find(t => t.n === Number(m[1])) : tasks.find(t => t.id === d.key || `${t.id}-check` === d.key)
        if (task) selectPart(task.id)
        else if (d.kind === "judge" || d.key === "short-check") { startTransition(() => setWorkDetailsOpen(true)); jumpTo('[data-target="rounds"]') }
        else jumpTo('[data-target="details"]', true)
      }}
      onLeftItem={key => {
        const nMatch = /^(?:open|join)-(\d+)$/.exec(key)
        const byN = nMatch ? tasks.find(t => t.n === Number(nMatch[1])) : undefined
        if (byN) selectPart(byN.id)
        else if (tasks.some(t => t.id === key)) selectPart(key)
        else if (key.startsWith("finding-") || key === "step-judge" || key === "step-short") { startTransition(() => setWorkDetailsOpen(true)); jumpTo('[data-target="rounds"]') }
        else if (key === "step-approve-plan") { togglePlan(true); jumpTo('[data-target="plan"]') }
        else if (key === "open-more") { startTransition(() => setWorkDetailsOpen(true)); jumpTo('[data-target="way"]') }
      }}
      onSelectPart={selectPart} onTry={handleTry} watch={watch} />
  )
}

/** Connected drop-in QuestPage using granular Zustand selectors. */
export function QuestPage({ project, questId, target, backTo, backLabel, backShort }: {
  project?: Project; questId: string; target?: string; backTo: string; backLabel: string; backShort: string
}) {
  const role = useRole()
  const guest = role === "guest"
  const jumpSeq = useJumpSeq()
  const quests = useQuests()
  const allTasks = useAllTasks()
  const tasks = useTasks(questId)
  const servers = useServers()
  const users = useUsers()
  const leaders = useLiveStore(s => s.leader)
  const connState = useConnectionState()
  const hellos = useLiveStore(s => s.hellos)
  const wrong = useLiveStore(s => s.wrong)
  const me = useLiveStore(s => (guest ? undefined : s.me))
  const numericQuestN = /^\d+$/.test(questId) ? Number(questId) : undefined
  const q = useLiveStore(s => s.quest.find(x =>
    x.project === project?.id && (x.id === questId || (numericQuestN !== undefined && x.n === numericQuestN)),
  ))
  const [loadingQuest, setLoadingQuest] = useState(false)
  const fetchedQuestRef = useRef("")
  useEffect(() => {
    if (q || connState !== "open" || !questId) { setLoadingQuest(false); return }
    const key = `${project?.id ?? ""}:${questId}:${hellos}`
    if (fetchedQuestRef.current === key) return
    fetchedQuestRef.current = key
    let alive = true
    setLoadingQuest(true)
    const fetchMissing = async () => {
      if (numericQuestN !== undefined && project?.id) {
        let safety = 0
        while (alive && safety < 20) {
          safety++
          const snap = liveSnapshot()
          if (snap.quest.some(x => x.project === project.id && (x.id === questId || x.n === numericQuestN))) break
          const remaining = snap.moreQuests?.[project.id] ?? 0
          if (remaining <= 0) break
          const res = await loadOlderQuests({ project: project.id, limit: OLDER_QUESTS_MAX })
          if (!res.ok) break
          const after = liveSnapshot().moreQuests?.[project.id] ?? 0
          if (after >= remaining) break
        }
        return
      }
      await loadQuestById(questId, project?.id)
    }
    void fetchMissing().finally(() => { if (alive) setLoadingQuest(false) })
    return () => { alive = false }
  }, [q, connState, questId, numericQuestN, project?.id, hellos])
  const locked = useProjectArchived(q?.project)
  const hero = useLeader(q?.hero)
  const fallbackProject = useProject(project ? undefined : q?.project)
  const questProject = project ?? fallbackProject
  const messages = useLiveStore(useShallow(s => (guest || !q ? EMPTY_MESSAGES : s.message.filter(m => m.from === "you" && !m.wake && m.about === q.id))))
  const media = useLiveStore(useShallow(s => (!q?.media?.length ? EMPTY_MEDIA : s.media.filter(m => q.media!.includes(m.id)))))
  const qNotes = useLiveStore(useShallow(s => (guest || !q ? EMPTY_NOTES : questNotes(s.tavern, q.project, q.id))))
  const laterQuest = useLiveStore(s => (q && q.laterQuest !== undefined ? s.quest.find(x => x.project === q.project && x.n === q.laterQuest) : undefined))

  const usualMap = useMemo(
    () => q && !guest ? usual(quests, allTasks, q.project, { live: !!questProject?.live }) : undefined,
    [q?.project, guest, quests, allTasks, questProject?.live],
  )
  const titleOf = useMemo(() => {
    if (!q) return undefined
    const byN = new Map(quests.filter(x => x.project === q.project && x.n !== undefined).map(x => [x.n!, x.title]))
    return (n: number) => byN.get(n)
  }, [q?.project, quests])
  const tell = useCallback((what: string, text?: string) => (q && !guest ? order("quest", { id: q.id, what, text, ...reviewed(q, questProject) }) : false), [q, questProject, guest])
  const handleAnswer = useCallback((questionId: string, text: string) => (q && !guest ? order("answer", { quest: q.id, question: questionId, text }) : false), [q?.id, guest])

  const summaryKey = q && !guest && !q.may ? `${q.id}:${q.state}:${q.commit ?? ""}:${tasks.map(t => t.commit ?? "").join(",")}` : ""
  const [summaryInfo, setSummaryInfo] = useState(() => summaryKey ? getQuestSummary(summaryKey) : undefined)
  const needsFilesForPlace = useMemo(() => !guest && q ? questHasLocalPaths(q, tasks) : false, [guest, q, tasks])
  const hasLikelyChanges = useMemo(() => !guest && !!(q && (q.commit || tasks.some(t => t.commit || t.run?.branch))), [guest, q, tasks])

  useEffect(() => {
    if (guest || !q || !summaryKey) { setSummaryInfo(undefined); return }
    const cached = getQuestSummary(summaryKey)
    if (cached) { setSummaryInfo(cached); return }
    if (!needsFilesForPlace && !hasLikelyChanges) { setSummaryInfo(undefined); return }
    const ac = new AbortController()
    void fetchQuestSummary(q.id, summaryKey, ac.signal).then(info => {
      if (!ac.signal.aborted && info) setSummaryInfo(info)
    })
    return () => ac.abort()
  }, [guest, q?.id, summaryKey, needsFilesForPlace, hasLikelyChanges])

  return <>
    <style>{agentCss}</style>
    <QuestPageView q={q} questId={questId} tasks={tasks} quests={quests} allTasks={allTasks} messages={messages} servers={servers}
      hero={hero} project={questProject} leaders={leaders} users={users} media={media} notes={qNotes} me={me} usualMap={usualMap}
      titleOf={titleOf} laterQuest={laterQuest} locked={locked} guest={guest} backTo={backTo} backLabel={backLabel} backShort={backShort}
      target={target} jumpSeq={jumpSeq} connected={connState === "open"} reconnectKey={hellos} wrong={wrong} tell={tell} onAnswer={handleAnswer} onGo={go}
      changedFiles={needsFilesForPlace ? summaryInfo?.files : undefined} questChanges={summaryInfo?.count} loadingQuest={loadingQuest} />
    <style>{questCss}</style>
    <style>{attributionCss}</style>
    <style>{deadlineCss}</style>
    <style>{fightCss}</style>
  </>
}

export { buildTimeline, formatMs, questGlance, questHasLocalPaths, synthQuestAgents, tabForTarget, type QuestPageViewProps, type QuestTab, type TimelineItem }
