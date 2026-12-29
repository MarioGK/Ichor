import { startEstimate } from "../../../status/eta.ts"
import { reviewed } from "../../../quest-confirmation.ts"
/**
 * Compact board row / expandable quest card (QuestCardView) and its live wrapper (QuestCard).
 * Drop-in replacement for src/web/quest.tsx's QuestCard.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { secretQuestion } from "../../../ask-risk.ts"
import { canRejectPlan } from "../../../reject-quest.ts"
import { sortsThroughGod } from "../../../additions.ts"
import { noticeOf, releaseMove } from "../../../notice.ts"
import { isMultiRepoQuest } from "../../../repos.ts"
import type { ModelNames } from "../../../model-words.ts"
import { can } from "../../../rights.ts"
import { hide } from "../../../secret.ts"
import { eta, usual, type Status, type StatusGroup, type Usual } from "../../../status.ts"
import { ANSWER_HINT } from "../../../status/shared.ts"
import type { Leader, Project, Quest, Server, Task } from "../../../types.ts"
import { feel } from "../../effects/feel.ts"
import { reducedMotion } from "../../effects/prefs.ts"
import { sends } from "../../device.ts"
import { useKeptText } from "../../kept-text.ts"
import {
  order,
  useAllTasks,
  useLeader,
  useLiveSlice,
  useProject,
  useProjectArchived,
  useRole,
  useTasks,
} from "../../live.ts"
import { useLimitNames } from "../../model-places.tsx"
import { canOrderSmall } from "../../promises.tsx"
import { proofHref } from "../../places.ts"
import { Icon, questPath } from "../../ui.tsx"
import type { EtaModel } from "../glance.ts"
import { GoLiveCard } from "../golive.tsx"
import { Button, FirstMark, Meter, Tag, useSlowClock, type Move, type Tone } from "../kit.tsx"
import { HelpAnswer, hasHelpAnswer } from "../help-answer.tsx"
import { QuestionCard } from "../question.tsx"
import { questRepoEntries } from "../repo-ui.ts"
import { BeingArt, beingStateForQuest, QuestArt } from "./art.tsx"
import {
  CardActionRow,
  CardAge,
  CardDetails,
  CardStepLine,
  Clamp,
  ClampList,
  GoLiveAdditions,
  LiveWorkers,
  RunningPartySummary,
} from "./card-parts.tsx"
import { isFirstActive, isMovedUpActive, questToGlance, resolveActiveFirst } from "./model.ts"

export type QuestCardViewProps = {
  q: Quest
  tasks: Task[]
  hero?: Leader
  project?: Project
  allQuests?: readonly Quest[]
  servers?: readonly Server[]
  etaModel?: EtaModel
  modelNames?: ModelNames
  usualMap?: Usual
  titleOf?: (n: number) => string | undefined
  owner: boolean
  locked?: boolean
  /** Optional direct hash destination to the existing delivery recovery page for a global owner. */
  deliveryRecoveryHref?: string
  /** Overrides say().group when counts.ts classifies an archived-room quest as waiting. */
  groupOverride?: StatusGroup
  full?: boolean
  chosen?: boolean
  selected?: boolean
  changed?: boolean
  partDone?: boolean
  /** When true (on the board), renders as a compact row that unfolds in place on click. */
  expandable?: boolean
  defaultExpanded?: boolean
  hideBuilt?: boolean
  connected?: boolean
  wrong?: string
  /** Optional precomputed activeFirst from QuestsView so 60 cards do not recompute it individually. */
  activeFirst?: ReturnType<typeof resolveActiveFirst>
  /** Optional precomputed status from QuestsView so collapsed cards do not re-run say(). */
  precomputedStatus?: Status
  tell?: (what: string, text?: string) => boolean
  onTell?: (id: string, what: string, text?: string) => boolean
  onAnswer?: (questionId: string, text: string) => boolean
  onAnswerQuest?: (questId: string, questionId: string, text: string) => boolean
  now?: number
  onSelect?: (q: Quest) => void
}

/** Share the release draft with the quest page, including after the row is filtered out. */
function ReleaseChange({
  id, send, close,
}: {
  id: string
  send: (text: string) => boolean
  close: () => void
}) {
  const [draft, setDraft] = useKeptText(`quest ${id} change`)
  return (
    <form
      className="gb-inline-form"
      onSubmit={e => {
        e.preventDefault()
        const text = draft.trim()
        if (text && send(text)) {
          setDraft("", draft)
          close()
        }
      }}
    >
      <textarea
        name="text"
        rows={3}
        autoFocus
        maxLength={8000}
        value={draft}
        onChange={e => setDraft(e.target.value)}
        aria-label="What to change"
        placeholder="What should be different?"
        onKeyDown={e => {
          if (sends(e)) {
            e.preventDefault()
            e.currentTarget.form?.requestSubmit()
          }
          if (e.key === "Escape") {
            e.stopPropagation()
            close()
          }
        }}
      />
      <div className="gb-actions">
        <Button type="submit" kind="main" size="sm" disabled={!draft.trim()}>Send</Button>
        <Button kind="quiet" size="sm" onClick={close}>Cancel</Button>
      </div>
    </form>
  )
}

export const QuestCardView = memo(function QuestCardView({
  q,
  tasks,
  hero,
  project,
  allQuests,
  servers,
  etaModel: modelProp,
  modelNames: providedNames,
  usualMap,
  titleOf,
  owner,
  locked,
  deliveryRecoveryHref,
  groupOverride,
  full,
  chosen,
  selected,
  changed,
  partDone,
  expandable = false,
  defaultExpanded,
  hideBuilt,
  connected = true,
  wrong,
  activeFirst: activeFirstProp,
  precomputedStatus,
  tell: tellProp,
  onTell,
  onAnswer,
  onAnswerQuest,
  now: overrideNow,
  onSelect,
}: QuestCardViewProps) {
  const tell = useCallback(
    (what: string, text?: string) => (tellProp ? tellProp(what, text) : onTell ? onTell(q.id, what, text) : false),
    [tellProp, onTell, q.id],
  )
  const canAct = owner && !locked
  const rowRef = useRef<HTMLElement | null>(null)
  const refNow = useSlowClock(overrideNow ?? q.ended)
  const visibleQuestions = useMemo(
    () => (q.may && !project?.projectOwner ? [] : q.questions ?? []).filter(x => x.state !== "open" || (q.state !== "delivered" && q.state !== "stopped")),
    [q.questions, q.state, q.may, project?.projectOwner],
  )
  const openQuestions = useMemo(
    () => visibleQuestions.filter(x => x.state === "open"),
    [visibleQuestions],
  )
  const orderedQuestions = useMemo(
    () => [...openQuestions, ...visibleQuestions.filter(x => x.state !== "open")],
    [openQuestions, visibleQuestions],
  )
  // A plan has its own rejection. Give only one ordinary question the full
  // quest needed for a guarded rejection, while keeping every answer editor.
  const planRejection = (full || canOrderSmall(q, tasks)) && canRejectPlan(q)
  const rejection = !planRejection && openQuestions.find(item => item.kind === "asked" && !secretQuestion(item))
  const questionContext = { id: q.id, n: q.n, title: q.title, project: q.project, may: q.may }
  const [expanded, setExpanded] = useState(() => defaultExpanded ?? (!expandable || !!chosen || openQuestions.length > 0))
  const [goLiveChange, setGoLiveChange] = useState(false)
  const [goLiveSent, setGoLiveSent] = useState<string[]>([])
  const showGoLive = useRef(false)

  useEffect(() => {
    if (chosen) {
      if (expandable) setExpanded(true)
      const card = rowRef.current?.querySelector('[data-golive-card="true"]')
      if (!card) showGoLive.current = true
      ;(card ?? rowRef.current)?.scrollIntoView({ block: card ? "start" : "nearest", behavior: reducedMotion() ? "auto" : "smooth" })
    }
  }, [chosen, expandable])

  useEffect(() => {
    if (!expanded || !showGoLive.current) return
    showGoLive.current = false
    rowRef.current?.querySelector('[data-golive-card="true"]')?.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" })
  }, [expanded])

  const liveNames = useLimitNames(q, canAct && !providedNames && !!q.wants)
  const modelNames = providedNames ?? liveNames
  const computedActiveFirst = useMemo(
    () => (activeFirstProp === undefined && canAct ? resolveActiveFirst(allQuests) : undefined),
    [activeFirstProp, canAct, allQuests],
  )
  const activeFirst = activeFirstProp !== undefined ? activeFirstProp : computedActiveFirst
  const isFirst = isFirstActive(q, canAct, activeFirst, allQuests)
  const isMovedUp = isMovedUpActive(q, canAct, activeFirst, allQuests)
  const effectiveQ = useMemo(
    () => ((q.first && !isFirst) || (q.firstFor !== undefined && !isMovedUp) ? { ...q, first: undefined, firstFor: undefined } : q),
    [q, isFirst, isMovedUp],
  )

  const isOpen = !expandable || expanded
  const { glance, status, qSteps, parts } = useMemo(
    () =>
      questToGlance(effectiveQ, tasks, {
        hero,
        project,
        allQuests,
        servers,
        model: modelProp,
        modelNames,
        usualMap,
        titleOf,
        precomputedStatus,
        compact: !isOpen,
        owner,
        locked,
        now: refNow,
      }),
    [effectiveQ, tasks, hero, project, allQuests, servers, modelProp, modelNames, usualMap, titleOf, precomputedStatus, isOpen, owner, locked, refNow],
  )

  const href = `#${questPath(q)}`
  const rowKind: StatusGroup = groupOverride ?? status.group
  const needsEta = isOpen || rowKind === "run"
  const questEta = useMemo(
    () => (needsEta ? startEstimate(eta(q, tasks, usualMap, { now: refNow, guest: !owner, live: !!project?.live, archived: !!locked })) : undefined),
    [needsEta, q, tasks, usualMap, refNow, owner, project?.live, locked],
  )
  const showNeeds = canAct && status.needs && rowKind === "you"
  const isPushAsk = canAct && (!q.may || !!project?.projectOwner) && rowKind === "you" && q.state === "push?" && !q.wants && can(q, "push")
  const primaryAct = canAct && rowKind === "you" ? status.act : (canAct && !status.needs ? status.act : undefined)
  const showPrimaryOnRow = expandable && !!primaryAct && (primaryAct.what !== "push" || isPushAsk) && !(isOpen && isPushAsk)
  const pushMove = releaseMove(!!project?.live)
  const goLiveMoves: Move[] = isPushAsk
    ? [
        pushMove,
        ...(can(q, "change") ? [{ id: "change", say: "Change something", tip: "Tell the Leader what to adjust." }] : []),
        ...(can(q, "stop") ? [{ id: "stop", say: "Stop", tip: "Stop without putting the finished work live.", asksFirst: true }] : []),
      ]
    : []
  const rowTone: Tone = showNeeds ? "you" : rowKind === "run" ? "run" : rowKind === "wait" ? "wait" : glance.tone
  const showRecovery = canAct && !!deliveryRecoveryHref
  // Keep other status messages, e.g. a delivery failure alongside a question.
  const answeringHere = expandable && canAct && openQuestions.length > 0 && status.you === ANSWER_HINT

  useEffect(() => {
    if (!isPushAsk) setGoLiveChange(false)
  }, [isPushAsk])

  const toggleOpen = () => {
    onSelect?.(q)
    if (!expandable) return
    const next = !expanded
    feel(next ? "open" : "close")
    showGoLive.current = next && isPushAsk
    setExpanded(next)
  }

  const helpView = owner && (
    (q.state === "stuck" && (q.help?.state === "looking" || q.help?.state === "asked"))
    || (q.state !== "stuck" && !!q.help?.case && (q.help.state === "looking" || q.help.state === "asked"))
  ) ? q.help!.state : undefined

  const showRowState = !isOpen && !showPrimaryOnRow && (rowKind !== "run" || !!helpView)
  const etaQuest = questEta?.short && questEta.shortPresentation ? questEta.shortPresentation.quest : undefined
  const touchedRepos = useMemo(
    () => (owner && !q.may && project && isMultiRepoQuest(project, tasks, q) ? questRepoEntries(project, q, tasks) : []),
    [owner, q, project, tasks],
  )

  const rowSummary = (
    <>
      <span className="gb-row-head">
        {q.n !== undefined && <span className="gb-qnum">#{q.n}</span>}
        {isFirst && <FirstMark />}
        <span className="gb-row-title">{q.title}</span>
        {expandable && owner && <Icon name="down" size={13} />}
      </span>

      {touchedRepos.length > 0 && (
        <span className="gb-row-repos" aria-label="Repositories">
          {touchedRepos.map(entry => (
            <span key={entry.repo.id} className="gb-row-repo">
              <Icon name="repo" size={11} />
              <span>{entry.repo.name}</span>
            </span>
          ))}
        </span>
      )}

      {!isOpen && (rowKind === "run" && !helpView ? (
        <RunningPartySummary
          hero={owner ? hero : undefined}
          workers={owner ? glance.now : []}
          statusNow={status.now}
          state={glance.state}
          progress={glance.progress}
          etaShort={questEta?.short}
          etaQuest={etaQuest}
          etaAtMost={!!questEta?.atMostOnly}
          owner={owner}
          now={overrideNow}
        />
      ) : (
        <span className="gb-row-why">{isPushAsk ? noticeOf(q).line : status.now}</span>
      ))}
    </>
  )

  return (
    <article
      ref={rowRef}
      className="gb-row"
      data-quest={q.id}
      data-state={q.state}
      data-group={status.group}
      data-row={rowKind}
      data-needs={showNeeds || undefined}
      data-first={isFirst || undefined}
      data-moved-up={isMovedUp || undefined}
      data-help={helpView}
      data-full={full || undefined}
      data-chosen={chosen || undefined}
      data-selected={selected || chosen || undefined}
      data-changed={changed || undefined}
      data-part-done={partDone || undefined}
      data-expanded={isOpen || undefined}
      data-guest={!owner || undefined}
    >
      {changed && <span className="gb-row-flash" aria-hidden="true" />}

      <div className="gb-row-top">
        <div className="gb-row-art">
          <QuestArt q={q} live={project?.live} size={rowKind === "run" ? 36 : 34} />
          {owner && rowKind === "run" && !isOpen && !q.small && (
            <span className="gb-being-badge" title={hero ? `${hero.name} (Lv ${hero.level})` : "Leader at work"}>
              <BeingArt hero={hero} state={beingStateForQuest(q)} size={22} />
            </span>
          )}
          {owner && rowKind !== "run" && !isOpen && !q.small && (
            <span className="face" aria-hidden="true" />
          )}
        </div>

        {expandable && owner ? (
          <button
            type="button"
            className="gb-row-main"
            aria-expanded={isOpen}
            onClick={toggleOpen}
          >
            {rowSummary}
          </button>
        ) : (
          <div className="gb-row-main" onClick={expandable ? toggleOpen : () => onSelect?.(q)}>
            {rowSummary}
          </div>
        )}

        {(showRecovery || showPrimaryOnRow || showRowState) && (
          <div className={showRecovery ? "gb-row-act gb-row-recovery" : "gb-row-act"}>
            {showRecovery && (
              <a
                className="gk-btn gb-row-recovery-link"
                data-kind="quiet"
                data-size="sm"
                data-recovery="delivery"
                aria-label={`Recover delivery for quest #${q.n}`}
                href={deliveryRecoveryHref}
              >
                <Icon name="open-quest" size={16} />
                <span className="gk-btn-label">Recover delivery</span>
              </a>
            )}
            {showPrimaryOnRow ? (
              <Button
                kind={showNeeds ? "you" : primaryAct.what === "first" ? "quiet" : "main"}
                size="sm"
                data-main-button=""
                aria-label={`${isPushAsk ? pushMove.say : primaryAct.label} quest #${q.n}`}
                tip={isPushAsk ? pushMove.tip : status.next}
                onClick={() => tell(primaryAct.what, primaryAct.text)}
              >
                {isPushAsk ? pushMove.say : primaryAct.label}
              </Button>
            ) : showRowState && (
              <Tag tone={rowTone} shape={showNeeds ? "bolt" : "dot"}>{glance.state}</Tag>
            )}
          </div>
        )}
      </div>

      {rowKind !== "done" && (
        <div className="gb-row-bar" data-motion-caption="progress" data-quest={q.id}>
          <Meter value={glance.progress} parts={parts} tone={rowTone} size="sm" />
        </div>
      )}

      {(changed || partDone) && (
        <span
          className="gb-row-state-note"
          data-motion-caption={partDone ? "part-done" : "flash"}
          data-quest={q.id}
        >
          {q.n !== undefined ? `#${q.n} ` : ""}{partDone ? "part done" : "updated"}
        </span>
      )}

      {isOpen && (
        <div className="gb-row-detail">
          <div className="gb-row-meta">
            {owner && !q.small && (
              <BeingArt hero={hero} state={beingStateForQuest(q)} size={28} />
            )}
            <Tag tone={rowTone} pulse={rowKind === "run"} shape={showNeeds ? "bolt" : "dot"}>
              {glance.state}
            </Tag>
            {owner && !q.small && hero && <small>{hero.name}</small>}
            {rowKind === "run" && <span className="gb-row-percent">{Math.round(glance.progress * 100)}%</span>}
            {owner && <CardAge q={q} now={overrideNow} />}
          </div>

          {owner && !locked && hasHelpAnswer(q) ? <HelpAnswer quest={q} /> : !isPushAsk && !answeringHere && (
            <div className="gb-status" aria-live="polite" aria-atomic="true">
              <p className="gb-status-now">{status.now}</p>
              <p className="gb-status-next">{status.next}</p>
              <p className="gb-status-you" data-calm={!status.needs || undefined}>{status.you}</p>
            </div>
          )}

          {orderedQuestions.length > 0 && (
            <div className="gb-questions" style={{ display: "grid", gap: "var(--space-2)" }}>
              {orderedQuestions.map(item => (
                <QuestionCard
                  key={item.id}
                  question={item}
                  quest={item === rejection ? q : questionContext}
                  owner={owner}
                  connected={connected}
                  archived={!!locked}
                  error={wrong}
                  compact
                  onAnswer={(questionId, text) =>
                    onAnswer
                      ? onAnswer(questionId, text)
                      : onAnswerQuest
                        ? onAnswerQuest(q.id, questionId, text)
                        : order("answer", { quest: q.id, question: questionId, text })
                  }
                />
              ))}
            </div>
          )}

          {owner && glance.now.length > 0 && <LiveWorkers items={glance.now} now={overrideNow} />}

          <CardStepLine qSteps={qSteps} questEta={questEta} guest={!owner} />

          {q.state === "asking" && q.plan?.summary && (
            <Clamp text={q.plan.summary} className="gb-summary" limit={full ? 360 : 180} />
          )}

          {owner && q.state === "asking" && q.plan && (q.plan.assumed.length > 0 || q.plan.risks.length > 0) && (
            <div className="gb-decide">
              <ClampList title="Taken for granted" items={q.plan.assumed} max={full ? 6 : 2} limitChars={full ? 180 : 120} />
              <ClampList title="What can go wrong" items={q.plan.risks} max={full ? 6 : 2} limitChars={full ? 180 : 120} />
            </div>
          )}

          {isPushAsk && (
            <GoLiveCard
              pushTarget={project?.live ? undefined : project?.branch}
              quest={q}
              moves={goLiveMoves}
              expandedMoveId={goLiveChange ? "change" : undefined}
              onMove={m => {
                if (m.id === "change" && can(q, "change")) {
                  setGoLiveChange(v => !v)
                  return
                }
                if (m.id === "push" && can(q, "push")) tell("push")
                else if (m.id === "stop" && can(q, "stop")) tell("stop")
              }}
              composer={goLiveChange ? (
                <ReleaseChange
                  key={q.id}
                  id={q.id}
                  close={() => setGoLiveChange(false)}
                  send={text => {
                    if (!tell("say", text)) return false
                    if (sortsThroughGod(q) && q.help?.state !== "asked" && !q.help?.question) setGoLiveSent(p => [...p, hide(text).trim()])
                    return true
                  }}
                />
              ) : undefined}
            />
          )}
          {isPushAsk && full && <GoLiveAdditions q={q} pending={goLiveSent} />}

          {q.state === "delivered" && !hideBuilt && q.built && (
            <Clamp text={q.built} className="gb-summary" limit={full ? 360 : 180} />
          )}

          {canAct && !isPushAsk && (
            <CardActionRow
              q={effectiveQ}
              tasks={tasks}
              status={status}
              full={full}
              tell={tell}
              hidePrimary={showPrimaryOnRow}
            />
          )}

          {owner && (
            <div className="gb-card-foot">
              {!(showRecovery && deliveryRecoveryHref === href) && (
                <a className="gb-open-link" href={href} aria-label={`Open the quest #${q.n}`} aria-current={chosen ? "page" : undefined}>
                  Open the quest
                </a>
              )}
              {!q.may && (
                <a className="gb-open-link" href={proofHref({ at: "w", id: q.project }, q.id)} aria-label={`Proof for quest #${q.n}`}>
                  Proof
                </a>
              )}
            </div>
          )}

          {owner && <CardDetails q={q} tasks={tasks} project={project} />}
        </div>
      )}
    </article>
  )
})

/** Live drop-in replacement for src/web/quest.tsx's QuestCard. */
export const QuestCard = memo(function QuestCard({
  q,
  full,
  chosen,
  selected,
  changed,
  partDone,
  expandable,
  hideBuilt,
  project: projectProp,
  usualMap: usualProp,
  titleOf: titleProp,
  onSelect,
}: {
  q: Quest
  full?: boolean
  chosen?: boolean
  selected?: boolean
  changed?: boolean
  partDone?: boolean
  expandable?: boolean
  hideBuilt?: boolean
  project?: Project
  usualMap?: Usual
  titleOf?: (n: number) => string | undefined
  onSelect?: (q: Quest) => void
}) {
  const role = useRole()
  const owner = role !== "guest"
  const locked = useProjectArchived(q.project)
  const tasks = useTasks(q.id)
  const hero = useLeader(q.hero)
  const projectFromStore = useProject(q.project)
  const { allQuests, servers, connected, wrong } = useLiveSlice(s => ({
    allQuests: s.quest,
    servers: s.server,
    connected: s.state === "open",
    wrong: s.wrong,
  }))
  const allTasks = useAllTasks()
  const project = projectProp ?? projectFromStore
  const usualMap = useMemo(
    () => usualProp ?? (owner ? usual(allQuests, allTasks, q.project, { live: !!project?.live }) : undefined),
    [usualProp, owner, allQuests, allTasks, q.project, project?.live],
  )
  const titleOf = useMemo(() => {
    if (titleProp) return titleProp
    const byN = new Map(allQuests.filter(x => x.project === q.project && x.n !== undefined).map(x => [x.n!, x.title]))
    return (n: number) => byN.get(n)
  }, [titleProp, allQuests, q.project])
  const tell = useCallback((what: string, text?: string) => order("quest", { id: q.id, what, text, ...reviewed(q, project) }), [q, project])
  const handleAnswer = useCallback((questionId: string, text: string) => order("answer", { quest: q.id, question: questionId, text }), [q.id])

  return (
    <QuestCardView
      q={q}
      tasks={tasks}
      hero={hero}
      project={project}
      allQuests={allQuests}
      servers={servers}
      usualMap={usualMap}
      titleOf={titleOf}
      owner={owner}
      locked={locked}
      full={full}
      chosen={chosen}
      selected={selected}
      changed={changed}
      partDone={partDone}
      expandable={expandable}
      hideBuilt={hideBuilt}
      connected={connected}
      wrong={wrong}
      tell={tell}
      onAnswer={handleAnswer}
      onSelect={onSelect}
    />
  )
})
