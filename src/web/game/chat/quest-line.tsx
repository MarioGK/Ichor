import { reviewed } from "../../../quest-confirmation.ts"
/**
 * Living QuestLine (3 tiers):
 *  - Delivered / Stopped: single compact <=56px row with the result
 *  - Running / Waiting: compact row + thin 3px bar + ETA
 *  - Needs you: delegated to QuestGoldCard (GoLiveCard / gold Plate)
 * Live-connected `QuestLine` wrapper uses granular Zustand selectors so unrelated store changes do not re-render rows.
 */
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { provenCount, provenRows } from "../../../proven.ts"
import { badge, canBeFirst, eta, say, usual, type QuestEta, type Status, type Usual } from "../../../status.ts"
import type { Leader, Message as MessageDoc, Project, Quest, Run, Task } from "../../../types.ts"
import { citeAttr } from "../../cite.tsx"
import { notifySent, useQuestVoice } from "../../dictation.tsx"
import { feel } from "../../effects/feel.ts"
import { etaSeenRef } from "../../eta-seen.ts"
import { useKeptText } from "../../kept-text.ts"
import {
  liveSnapshot,
  order,
  useLeader,
  useLiveStore,
  useProject,
  useProjectArchived,
  useRole,
  useTasks,
} from "../../live.ts"
import { useLimitNames } from "../../model-places.tsx"
import { isBehind } from "../../promises.tsx"
import { ReportView } from "../../report.tsx"
import { isShortCheck, needs, over, questPath } from "../../ui.tsx"
import { deliveryLabel } from "../delivery.ts"
import { questGlance, type EtaModel } from "../glance.ts"
import {
  Button,
  FirstMark,
  Glyph,
  SigilFrame,
  useSlowClock,
  type QuestGlance,
  type Tone,
} from "../kit.tsx"
import {
  asAngel,
  computeQuestProgress,
  deliveryLinesOf,
  formatEtaBrief,
  safeInternalAgentHref,
  type StateLineKind,
} from "./helpers.ts"
import { QuestAge, QuestFoldDrawer } from "./quest-fold.tsx"
import { QuestGoldCard } from "./quest-gold-card.tsx"

export type QuestLineProps = {
  q: Quest
  tasks: Task[]
  hero?: Leader
  project?: Project
  usualMap?: Usual
  etaModel?: EtaModel
  titleOf?: (n: number) => string | undefined
  glance?: QuestGlance
  history?: readonly MessageDoc[]
  latestLine?: { message: MessageDoc; kind: StateLineKind }
  owner: boolean
  locked?: boolean
  hideBuilt?: boolean
  focusedMsgId?: string
  revealMsgId?: string
  revealQuest?: boolean
  /** Optional internal Ichor agent page resolver. */
  agentHref?: (run: Run) => string | undefined
  tell: (what: string, text?: string) => boolean
  onOpen?: (q: Quest) => void
  now?: number
  /** Where the quest with this number is shown, for the report's suggestions. */
  linkOf?: (n: number) => string | undefined
}

// Links can receive a click even after selecting words. Cancel only the click
// belonging to this drag, before both React and the window router see it.
function selectLinkedTitle(e: React.PointerEvent<HTMLAnchorElement>) {
  if (e.pointerType !== "mouse" || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  const title = (e.target as Element).closest(".gchat-qtitle-text")
  if (!title) return
  const link: HTMLAnchorElement = e.currentTarget
  const start = document.caretRangeFromPoint?.(e.clientX, e.clientY)
  const gesture = new AbortController()
  const options = { capture: true, signal: gesture.signal }
  const clear = () => gesture.abort()
  window.addEventListener("pointerdown", clear, options)
  window.addEventListener("pointercancel", clear, options)
  window.addEventListener("blur", clear, { signal: gesture.signal })
  link.addEventListener("dragstart", event => event.preventDefault(), options)
  window.addEventListener("pointerup", up => {
    if (up.pointerId !== e.pointerId) return
    const selection = window.getSelection()
    const distance = Math.hypot(up.clientX - e.clientX, up.clientY - e.clientY)
    if (!selection || !link.isConnected || distance < 3) return clear()
    // Some engines reserve drags inside links even with draggable=false.
    if (selection.isCollapsed && start && title.contains(start.startContainer)) {
      const end = document.caretRangeFromPoint(up.clientX, up.clientY)
      if (end && title.contains(end.startContainer)) {
        selection.setBaseAndExtent(start.startContainer, start.startOffset, end.startContainer, end.startOffset)
      }
    }
    if (selection.isCollapsed || !title.contains(selection.anchorNode)) return clear()
    link.addEventListener("click", click => {
      if (click.detail) click.preventDefault()
      clear()
    }, options)
    setTimeout(clear, 0)
  }, options)
}

export const QuestLineView = memo(function QuestLineView({
  q,
  tasks,
  hero,
  project,
  usualMap,
  etaModel: etaModelProp,
  titleOf,
  glance,
  history = [],
  latestLine,
  owner,
  locked = false,
  focusedMsgId,
  revealMsgId,
  revealQuest,
  agentHref,
  tell,
  onOpen,
  now: overrideNow,
  linkOf,
}: QuestLineProps) {
  const now = useSlowClock(overrideNow ?? (over(q) ? (q.ended ?? q.at) : undefined))
  const foldId = useId()
  const canAct = owner && !locked

  const hasFocusedHistory =
    (!!focusedMsgId && history.some(h => h.id === focusedMsgId))
    || (!!revealMsgId && history.some(h => h.id === revealMsgId))
    || !!revealQuest
    || (!!q.report && focusedMsgId === `quest-${q.id}`)
  const [unfolded, setUnfolded] = useState(hasFocusedHistory)
  const [writeMode, setWriteMode] = useState<"change" | "add">()
  const [draft, setDraft] = useKeptText(`quest ${q.id}`)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const typeDraft = (t: string) => { draftRef.current = t; setDraft(t) }

  useEffect(() => {
    if (hasFocusedHistory) setUnfolded(true)
  }, [hasFocusedHistory])

  const isUnfolded = unfolded || hasFocusedHistory

  const isLiveRow = !(canAct && needs(q)) && (q.state === "delivered" || q.state === "stopped")
  const result = q.state === "stopped"
    ? (q.joined !== undefined ? "Joined" : q.undo ? "Taken back" : "Stopped")
    : deliveryLabel(q, project?.live)
  const resultTone: Tone = q.state === "stopped" ? "wait" : result === "Live" ? "done" : "calm"

  const modelNames = useLimitNames(q, canAct)
  // Skip say() completely on collapsed Tier-1 live/stopped rows so 60 live quests cost zero CPU during scroll.
  const status: Status | undefined = useMemo(() => {
    if (isLiveRow && !isUnfolded) return undefined
    return say(q, tasks, {
      modelNames,
      guest: !owner,
      ask: project ? project.push === "ask" : undefined,
      live: !!project?.live,
      archived: locked,
      title: titleOf,
      now,
    })
  }, [isLiveRow, isUnfolded, q, tasks, modelNames, owner, project?.push, project?.live, locked, titleOf, now])

  const isGoldCard = canAct && (!!status?.needs || needs(q))
  const isWaitRow = !isGoldCard && !isLiveRow && (q.state === "paused" || isBehind(q) || status?.group !== "run")
  const canFirst = canAct && canBeFirst(q, tasks, { guest: !owner, archived: locked })
  const isFirst = canAct && !!q.first && !over(q)
  const isMovedUp = canAct && q.firstFor !== undefined && !q.first && !over(q)
  const canChange = q.state === "asking" || q.state === "push?" || q.state === "stuck"
  const voice = useQuestVoice(q, writeMode, setWriteMode, isGoldCard && canChange, false)
  const sendDraft = () => {
    const text = draftRef.current.trim()
    if (!writeMode || !text || !tell(writeMode === "change" && q.state === "asking" ? "change" : "say", text)) return
    notifySent(voice.field, text)
    feel("send")
    typeDraft("")
    setWriteMode(undefined)
  }

  // Compute questGlance lazily only for running/gold/unfolded quests so 60 live rows cost almost nothing.
  const resolvedGlance = useMemo<QuestGlance | undefined>(() => {
    if (glance) return glance
    if (isLiveRow && !isUnfolded) return undefined
    return questGlance(q, {
      tasks,
      project,
      leaders: hero ? [hero] : undefined,
      etaModel: etaModelProp,
      now,
      guest: !owner,
    })
  }, [glance, isLiveRow, isUnfolded, q, tasks, project, hero, etaModelProp, now, owner])

  const progress = resolvedGlance?.progress ?? computeQuestProgress(q, tasks, now)
  const questEta = useMemo<QuestEta | undefined>(() => {
    if (!owner || locked || isLiveRow || isGoldCard || !usualMap) return undefined
    return eta(q, tasks, usualMap, { now, live: !!project?.live, guest: !owner, archived: locked })
  }, [owner, locked, isLiveRow, isGoldCard, usualMap, q, tasks, now, project?.live])
  const fallbackGlanceEta = useMemo(
    () => (owner && !locked && !isLiveRow && !isGoldCard && !usualMap ? resolvedGlance?.eta : undefined),
    [owner, locked, isLiveRow, isGoldCard, usualMap, resolvedGlance?.eta],
  )
  const seenShort = useMemo(() => {
    if (!questEta?.known || !questEta.short || !questEta.shortPresentation) return undefined
    return { quest: questEta.shortPresentation.quest, text: questEta.short }
  }, [questEta])
  const seenShortRef = useMemo(
    () => etaSeenRef(seenShort?.quest, "short", seenShort?.text),
    [seenShort?.quest, seenShort?.text],
  )

  const href = `#${questPath(q)}`
  const handleRowOpen = onOpen
    ? (e: React.MouseEvent<HTMLAnchorElement>) => {
        if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
        e.preventDefault()
        feel("open", { el: e.currentTarget })
        onOpen(q)
      }
    : undefined

  const twoLineDone = latestLine?.kind === "done" && q.state === "delivered" ? deliveryLinesOf(latestLine.message) : undefined

  const agentLinks = useMemo(() => {
    if (!owner || !agentHref || !isUnfolded) return []
    const out: { key: string; who: string; href: string }[] = []
    const add = (key: string, who: string, run?: Run) => {
      if (!run) return
      const url = safeInternalAgentHref(agentHref(run))
      if (url) out.push({ key, who, href: url })
    }
    add("leader", "Leader", q.leader)
    for (const t of tasks) add(`t-${t.id}`, `Task ${t.n}`, t.run)
    add("judge", isShortCheck(q) ? "Check" : "Angel", q.judge)
    return out
  }, [owner, agentHref, isUnfolded, q, tasks])

  const questLabel = owner && q.n !== undefined ? `Quest ${q.n}: ${q.title}` : q.title
  const titleCite = citeAttr({
    quest: q.id,
    project: q.project,
    where: questLabel,
    from: "quest",
  })
  const planCite = citeAttr({
    quest: q.id,
    project: q.project,
    part: "plan",
    where: `${questLabel}, plan`,
    from: "quest",
  })
  const builtCite = citeAttr({
    quest: q.id,
    project: q.project,
    part: "built",
    where: `${questLabel}, what was built`,
    from: "quest",
  })

  const showPlanInFold = !isGoldCard && q.state === "asking" && !!q.plan?.summary
  const hasFoldContent = !isGoldCard || history.length > 0 || !!q.built || !!q.look ||
    !!q.why?.trim() || !!q.evidence?.length || !!resolvedGlance?.stats.length || agentLinks.length > 0

  // Green is for what Ichor ran itself; the Angel's own words stay plain.
  const counted = owner && isUnfolded || q.state === "push?" ? provenCount(provenRows(q, tasks)) : undefined
  const proven = !!counted && counted.all > 0 && counted.proven === counted.all

  const foldDrawer = isUnfolded && hasFoldContent ? (
    <QuestFoldDrawer
      foldId={foldId}
      q={q}
      owner={owner}
      isGoldCard={isGoldCard}
      status={status}
      resolvedGlance={resolvedGlance}
      showPlanInFold={showPlanInFold}
      planCite={planCite}
      builtCite={builtCite}
      twoLineDone={twoLineDone}
      proven={proven}
      history={history}
      questLabel={questLabel}
      focusedMsgId={focusedMsgId}
      agentLinks={agentLinks}
    />
  ) : null

  const chevronBtn = hasFoldContent ? (
    <button
      type="button"
      className="gchat-chev-btn"
      aria-expanded={isUnfolded}
      aria-controls={isUnfolded ? foldId : undefined}
      aria-label={isUnfolded ? `Fold details for ${q.title}` : `Unfold details for ${q.title}`}
      onClick={e => {
        e.stopPropagation()
        const next = !unfolded
        feel(next ? "open" : "close", { el: e.currentTarget })
        setUnfolded(next)
      }}
    >
      <Glyph name="down" size={14} className="gchat-chev-icon" />
    </button>
  ) : null

  // Memoize quest sigil spec so SigilFrame caches its procedural SVG data URL across renders.
  const questSigilProp = useMemo(
    () => ({
      id: q.id,
      n: q.n,
      title: q.title,
      sigil: q.plan?.sigil,
      tone: (isGoldCard ? "you" : isLiveRow ? resultTone : isWaitRow ? "wait" : "run") as Tone,
      state: isLiveRow ? (result === "Live" ? "live" : "planned") : (resolvedGlance?.state ?? badge(q, { guest: !owner })),
    }),
    [q.id, q.n, q.title, q.plan?.sigil, q.state, isGoldCard, isLiveRow, isWaitRow, result, resultTone, resolvedGlance?.state, owner],
  )

  // --- TIER 1: DELIVERED / STOPPED QUEST -> One compact row <= 56px ---
  if (isLiveRow) {
    const isStopped = q.state === "stopped"
    const rowContent = (
      <>
        <SigilFrame
          kind="quest"
          quest={questSigilProp}
          tone={resultTone}
          glow={result === "Live"}
          size={30}
        />
        <span className="gchat-qrow-main">
          <span className="gchat-qrow-title">
            {owner && q.n !== undefined && <span className="gchat-qrow-num">#{q.n}</span>}
            <span className="gchat-qtitle-text" {...titleCite}>{q.title}</span>
          </span>
        </span>
        <span className="gchat-qrow-end">
          {isStopped ? (
            <span className="gchat-qrow-age">{q.joined !== undefined && owner ? `Joined with #${q.joined}` : result}</span>
          ) : result === "Live" ? (
            <span className="gchat-live-mark">
              <span className="gchat-live-dot" aria-hidden="true" />
              <span>{result}</span>
            </span>
          ) : <span className="gchat-done-mark">{result}</span>}
          {owner && <QuestAge q={q} now={overrideNow} />}
        </span>
      </>
    )

    return (
      <article
        className="gchat-qrow"
        data-expanded={isUnfolded}
        data-tier={isStopped ? "wait" : result === "Live" ? "live" : "done"}
        data-quest={q.id}
        data-state={q.state}
        data-guest={!owner || undefined}
      >
        <div className="gchat-qrow-bar">
          {owner ? (
            <a className="gchat-qrow-hit" href={href} draggable={false} onPointerDown={selectLinkedTitle} onClick={handleRowOpen}>
              {rowContent}
            </a>
          ) : (
            <div className="gchat-qrow-hit" data-static="true">
              {rowContent}
            </div>
          )}
          {chevronBtn}
        </div>
        {q.report && <ReportView
          quest={q.id}
          report={q.report}
          cite={locked ? undefined : citeAttr({ quest: q.id, project: q.project, part: "report", where: `${questLabel}, report`, from: "quest" })}
          canAct={canAct}
          tell={tell}
          linkOf={linkOf}
        />}
        {voice.offers}
        {foldDrawer}
      </article>
    )
  }

  // Running and waiting share a row. Only running work has a progress bar.
  if (!isGoldCard) {
    const etaShort = questEta?.known && questEta.short
      ? questEta.short
      : (fallbackGlanceEta ? formatEtaBrief(fallbackGlanceEta) : undefined)
    const rightLabel = asAngel(resolvedGlance?.state || badge(q, { guest: !owner }))
    const rowContent = (
      <>
        <SigilFrame
          kind="quest"
          quest={questSigilProp}
          tone={isWaitRow ? "wait" : "run"}
          size={30}
          active={!isWaitRow}
        />
        <span className="gchat-qrow-main">
          <span className="gchat-qrow-title">
            {owner && q.n !== undefined && <span className="gchat-qrow-num">#{q.n}</span>}
            {isFirst && <FirstMark className="gchat-first-mark" />}
            <span className="gchat-qtitle-text" {...titleCite}>{q.title}</span>
          </span>
          {etaShort && <span ref={seenShort && etaShort === seenShort.text ? seenShortRef : undefined} className="gchat-qrow-eta" data-wait={isWaitRow || undefined}>{etaShort}</span>}
        </span>
        <span className="gchat-qrow-end">
          <span className="gchat-qrow-eta" data-wait={(isWaitRow || /^Wait/.test(rightLabel)) || undefined}>{rightLabel}</span>
        </span>
      </>
    )

    return (
      <article
        className="gchat-qrow"
        data-expanded={isUnfolded}
        data-tier={isWaitRow ? "wait" : "run"}
        data-quest={q.id}
        data-state={q.state}
        data-first={isFirst || undefined}
        data-moved-up={isMovedUp || undefined}
        aria-description={isFirst || isMovedUp ? status?.now : undefined}
        data-guest={!owner || undefined}
      >
        <div className="gchat-qrow-bar">
          {owner ? (
            <a className="gchat-qrow-hit" href={href} draggable={false} onPointerDown={selectLinkedTitle} onClick={handleRowOpen}>
              {rowContent}
            </a>
          ) : (
            <div className="gchat-qrow-hit" data-static="true">
              {rowContent}
            </div>
          )}
          {chevronBtn}
        </div>
        {canFirst && (
          <div className="gchat-qrow-acts">
            <Button
              kind="quiet"
              size="sm"
              data-main-button=""
              tip={status?.next || "Move this quest and what it waits for to the front of the line."}
              onClick={() => tell("first")}
            >
              This one first
            </Button>
          </div>
        )}
        {!isWaitRow && <div
          className="gchat-thin-bar"
          data-way=""
          role="progressbar"
          aria-label={`${q.title} progress`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
        >
          <span className="gchat-thin-fill" style={{ transform: `scaleX(${Math.max(0.04, Math.min(1, progress))})` }} />
        </div>}
        {voice.offers}
        {foldDrawer}
      </article>
    )
  }

  return (
    <QuestGoldCard
      q={q}
      project={project}
      status={status}
      href={href}
      questSigilProp={questSigilProp}
      titleCite={titleCite}
      planCite={planCite}
      isFirst={isFirst}
      isMovedUp={isMovedUp}
      canChange={canChange}
      canFirst={canFirst}
      writeMode={writeMode}
      setWriteMode={setWriteMode}
      draft={draft}
      typeDraft={typeDraft}
      areaRef={areaRef}
      voice={voice}
      sendDraft={sendDraft}
      selectLinkedTitle={selectLinkedTitle}
      handleRowOpen={handleRowOpen}
      chevronBtn={chevronBtn}
      foldDrawer={foldDrawer}
      tell={tell}
    />
  )
})

const EMPTY_QUESTS: Quest[] = []
const EMPTY_TASKS: Task[] = []

/** Live-connected QuestLine wrapper matching old QuestCard ergonomics, using granular Zustand selectors. */
export const QuestLine = memo(function QuestLine({
  q,
  hideBuilt,
  project: projectProp,
  usualMap: usualProp,
  etaModel: etaModelProp,
  titleOf: titleProp,
  glance,
  history,
  latestLine,
  focusedMsgId,
  revealMsgId,
  revealQuest,
  agentHref,
  onOpen,
  guest,
}: {
  guest?: boolean
  q: Quest
  hideBuilt?: boolean
  project?: Project
  usualMap?: Usual
  etaModel?: EtaModel
  titleOf?: (n: number) => string | undefined
  glance?: QuestGlance
  history?: readonly MessageDoc[]
  latestLine?: { message: MessageDoc; kind: StateLineKind }
  focusedMsgId?: string
  revealMsgId?: string
  revealQuest?: boolean
  agentHref?: (run: Run) => string | undefined
  onOpen?: (q: Quest) => void
}) {
  const role = useRole()
  const owner = guest !== undefined ? !guest : role !== "guest"
  const locked = useProjectArchived(q.project)
  const tasks = useTasks(q.id)
  const hero = useLeader(q.hero)
  const projectFromStore = useProject(projectProp ? undefined : q.project)
  // Avoid subscribing every QuestLine in Chat to global quest/task lists when the parent already passed usualMap & titleOf.
  const needQuests = (!usualProp && owner) || !titleProp
  const needTasks = !usualProp && owner
  const allQuests = useLiveStore(s => (needQuests ? s.quest : EMPTY_QUESTS))
  const allTasks = useLiveStore(s => (needTasks ? s.allTasks : EMPTY_TASKS))
  const project = projectProp ?? projectFromStore
  const usualMap = useMemo(
    () => usualProp ?? (owner ? usual(allQuests, allTasks, q.project, { live: !!project?.live }) : undefined),
    [usualProp, owner, allQuests, allTasks, q.project, project?.live],
  )
  const sharedEtaModel = etaModelProp ?? usualMap?.forecast?.model
  const titleOf = useMemo(() => {
    if (titleProp) return titleProp
    const byN = new Map(allQuests.filter(x => x.project === q.project && x.n !== undefined).map(x => [x.n!, x.title]))
    return (n: number) => byN.get(n)
  }, [titleProp, allQuests, q.project])
  const tell = useCallback((what: string, text?: string) => order("quest", { id: q.id, what, text, ...reviewed(q, project) }), [q, project])
  const linkOf = useCallback((n: number) => {
    const made = liveSnapshot().quest.find(x => x.project === q.project && x.n === n)
    return made && `#${questPath(made)}`
  }, [q.project])

  return (
    <QuestLineView
      q={q}
      tasks={tasks}
      hero={hero}
      project={project}
      usualMap={usualMap}
      etaModel={sharedEtaModel}
      titleOf={titleOf}
      glance={glance}
      history={history}
      latestLine={latestLine}
      owner={owner}
      locked={locked}
      hideBuilt={hideBuilt}
      focusedMsgId={focusedMsgId}
      revealMsgId={revealMsgId}
      revealQuest={revealQuest}
      agentHref={agentHref}
      tell={tell}
      onOpen={onOpen}
      linkOf={linkOf}
    />
  )
})
