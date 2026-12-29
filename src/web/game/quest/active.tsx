/** The active quest keeps one decision, editor and history across all screen sizes. */
import { keepQuestEditorVisible } from "./answer-viewport.ts"
import type { ReactNode, RefObject } from "react"
import { sortsThroughGod } from "../../../additions.ts"
import { secretQuestion } from "../../../ask-risk.ts"
import { canRejectQuest } from "../../../reject-quest.ts"
import { hide } from "../../../secret.ts"
import type { QuestEta, QuestStep, Status } from "../../../status.ts"
import type { Leader, Project, Quest, Task, User } from "../../../types.ts"
import { CiteGoneBanner, questCiteAttr, type CiteTarget } from "../../cite.tsx"
import { feel } from "../../effects/feel.ts"
import { order } from "../../live.ts"
import { EtaLine } from "../../now.tsx"
import type { PlaceFn, PlaceScope } from "../../places.ts"
import { PlanProofs } from "../../proof.tsx"
import type { QuestAddition } from "../../quest.tsx"
import type { TaskChangeCount } from "../../tasks.tsx"
import { questPath } from "../../ui.tsx"
import { buildWounds, JudgeFight, ProofShots, QuestSigilArt, type FightCiteOpen, type TryTarget } from "../fight.tsx"
import { HelpAnswer, hasHelpAnswer } from "../help-answer.tsx"
import { GoLiveCard } from "../golive.tsx"
import { Button, FirstMark, KeysHelp, Plate, pushToast, Tag, TipAnnouncer, ToastStack, You } from "../kit.tsx"
import { QuestDetails, QuestFindings } from "../quest-summary.tsx"
import { requestRejection } from "../reject-quest.tsx"
import { QuestionCard } from "../question.tsx"
import { TakeBack } from "../takeback.tsx"
import type { Move, QuestGlance, Tone } from "../types.ts"
import { angelWords, normProse, type QuestTab } from "./helpers.ts"
import { QuestJourney } from "./journey.tsx"
import { QuestOrders } from "./orders.tsx"
import { PartsMap } from "./parts-map.tsx"
import { QuestDeadline } from "./deadline.tsx"
import { QuestPriorityLine } from "./priority.tsx"
import { QuestLeft, QuestNow } from "./pulse.tsx"
import { StepBreakdown } from "./shared.tsx"
import { questSummary, RELEASE_APPROVAL } from "./summary.ts"
import { QuestSummary } from "./summary.tsx"
import { QuestDeadlineRow, QuestWatchNotice, type QuestWatchController } from "./watch.tsx"

export function QuestActiveView({
  mainRef,
  headingRef,
  panelId,
  activeTabId,
  activeTab,
  header,
  q,
  me,
  qBase,
  tasks,
  allQuests,
  hero,
  project,
  laterQuest,
  effectiveTone,
  glance,
  status,
  stepList,
  milestones,
  questEta,
  isFirst,
  isMovedUp,
  isGoLive,
  goLiveMoves,
  showGenericYou,
  showFight,
  showStandaloneShots,
  looseShots,
  openQuestions,
  pastQuestions,
  locked,
  guest,
  canAct,
  narrow,
  connected,
  wrong,
  citeDisabled,
  fightCiteOpen,
  activeCiteJumpSeq,
  flashed,
  clockNow,
  place,
  scope,
  goneCite,
  onClearGoneCite,
  composerMode,
  onComposerMode,
  goLiveDraft,
  onGoLiveDraft,
  draft,
  onDraft,
  additions,
  onSentAddition,
  planSection,
  askedSection,
  proofSection,
  releaseGoalSection,
  devDetailsSection,
  workDetailsOpen,
  selectedTaskId,
  onSelectTask,
  showDoneMap,
  onToggleDoneMap,
  taskCounts,
  markProof,
  tell,
  onAnswer,
  onRestore,
  onMove,
  leftAction,
  nowAction,
  onSelectPart,
  onTry,
  watch,
}: {
  mainRef: RefObject<HTMLElement | null>
  headingRef: RefObject<HTMLHeadingElement | null>
  panelId: string
  activeTabId: string
  activeTab: QuestTab
  header: ReactNode
  q: Quest
  me?: User
  qBase: string
  tasks: Task[]
  allQuests?: Quest[]
  hero?: Leader
  project?: Project
  laterQuest?: Quest
  effectiveTone: Tone
  glance: QuestGlance
  status: Status
  stepList: QuestStep[]
  milestones: ReactNode
  questEta?: QuestEta
  isFirst: boolean
  isMovedUp: boolean
  isGoLive: boolean
  goLiveMoves: Move[]
  showGenericYou: boolean
  showFight: boolean
  showStandaloneShots: boolean
  looseShots: ReturnType<typeof import("../fight.tsx").otherShots>
  openQuestions: NonNullable<Quest["questions"]>
  pastQuestions: NonNullable<Quest["questions"]>
  locked?: boolean
  guest?: boolean
  canAct: boolean
  narrow: boolean
  connected: boolean
  wrong?: string
  citeDisabled: boolean
  fightCiteOpen?: FightCiteOpen
  activeCiteJumpSeq?: number
  flashed?: string
  clockNow: number
  place?: PlaceFn
  scope?: PlaceScope
  goneCite?: CiteTarget
  onClearGoneCite: () => void
  composerMode: "change" | "add" | null
  onComposerMode: (m: "change" | "add" | null) => void
  goLiveDraft: string
  onGoLiveDraft: (t: string) => void
  draft: string
  onDraft: (t: string) => void
  additions: readonly QuestAddition[]
  onSentAddition: (text: string) => void
  planSection: ReactNode
  askedSection: ReactNode
  proofSection: ReactNode
  releaseGoalSection?: ReactNode
  devDetailsSection: ReactNode
  workDetailsOpen: boolean
  selectedTaskId: string | null
  onSelectTask: (id: string | null) => void
  showDoneMap: boolean
  onToggleDoneMap: () => void
  taskCounts?: Readonly<Record<number, TaskChangeCount>>
  markProof?: (file: File) => true | string | Promise<true | string>
  tell: (what: string, text?: string) => boolean
  onAnswer: (questionId: string, text: string) => boolean
  onRestore?: () => void
  onMove: (m: Move) => void
  leftAction: (key: string) => (() => void) | undefined
  nowAction: (d: import("../types.ts").Doing) => (() => void) | undefined
  onSelectPart: (taskId: string) => void
  onTry: (t: TryTarget) => void
  watch: QuestWatchController
}) {
  const rejectPlan = canAct && q.state === "asking" && canRejectQuest(q)
  // A full quest gives QuestionCard a guarded rejection. Only the first eligible
  // question needs it, and the plan decision already has one during review.
  const rejectQuestion = canAct && canRejectQuest(q) && !rejectPlan
    ? openQuestions.find(item => item.state === "open" && item.kind === "asked" && !secretQuestion(item))
    : undefined
  const questionContext = { id: q.id, n: q.n, title: q.title, project: q.project, may: q.may }
  // The open plan and its decision already provide review and approval on this page.
  const left = q.state === "asking" ? glance.left.filter(line => line.key !== "step-approve-plan") : glance.left
  const hasPulse = !isGoLive && (glance.now.length > 0 || left.length > 0)
  const hasBattlefield = showFight || tasks.length > 0 || !!proofSection
  const liveSummary = questSummary({ q, tasks, glance, status, guest, connected })
  const summary = <QuestSummary q={q} tasks={tasks} glance={glance} status={status} guest={guest} connected={connected} shown={[q.title]} variant="hud" />
  const state = angelWords(glance.state)
  const getsText = angelWords(glance.gets)
  const gets = normProse(getsText)
  const title = normProse(q.title)
  const showGets = !isGoLive && getsText && !(gets && (
    title === gets || title.startsWith(`${gets} `) || normProse(liveSummary.wish) === gets
    || liveSummary.changed.split(" · ").some(part => normProse(part) === gets)
  ))
  const decision = glance.you && angelWords(glance.you.text)
  const repeatedDecision = (q.state === "asking" && !q.wants) || (!!decision && [liveSummary.blocker, liveSummary.next].includes(decision))
  const deadlineAt = q.deadlineRev === undefined ? watch.deadlineAt : q.deadline?.at ?? null
  const timing = <>
    <div className="gq-timing">
      {questEta && (!isGoLive || questEta.known) && <EtaLine eta={questEta} large />}
      <QuestDeadline key={q.id} q={q} me={me} guest={guest} locked={locked} connected={connected} now={clockNow} legacyAt={watch.deadlineAt} />
      <QuestDeadlineRow watch={watch} questEta={questEta} allQuests={allQuests} projectId={q.project} now={clockNow}
        deadlineAt={deadlineAt} />
    </div>
    <QuestJourney steps={stepList} progress={glance.progress} live={!!project?.live} />
  </>
  // A passed Angel round alone cannot clear a failed check or an offline warning.
  const releaseWarning = q.state === "push?" && !q.wants && (!connected || liveSummary.blocker !== RELEASE_APPROVAL)
  const decisionFirst = isGoLive && narrow && !releaseWarning
  const answeringHelp = canAct && !guest && hasHelpAnswer(q)
  const timingAfter = narrow && !deadlineAt && (isGoLive || openQuestions.length > 0 || answeringHelp)
  const priority = <QuestPriorityLine q={q} restricted={!!guest || q.may !== undefined} />
  const priorityInHeading = !decisionFirst && (!!q.priorityReason?.trim() || (!!q.priority && q.priority !== "normal"))
  const ordersProps = {
    q, status, youMoves: answeringHelp ? undefined : isGoLive ? goLiveMoves : glance.you?.moves, tell, canAct,
    composerMode: isGoLive ? null : composerMode, onComposerMode,
    additions, onSentAddition, draft, onDraft, rejectionShown: !!rejectQuestion,
  }

  return (
    <main ref={mainRef} className="gq-page" data-quest={q.id} data-state={q.state} data-tab={activeTab}
      data-needs={(canAct && status.needs) || undefined} data-first={isFirst || undefined} data-moved-up={isMovedUp || undefined} data-guest={guest || undefined}>
      {header}
      <div ref={keepQuestEditorVisible} className="gq-scroll">
        <div id={panelId} role={guest ? undefined : "tabpanel"} aria-labelledby={guest ? undefined : activeTabId} className="gq-shell">
          {locked && !guest && (
            <Plate tone="wait" cut="sm" className="gq-archived" role="status">
              <p>This workspace is archived. Nothing runs.</p>
              <Button kind="main" size="sm" onClick={onRestore ?? (() => order("project", { id: q.project, archived: false }))}>Bring it back</Button>
            </Plate>
          )}
          {goneCite && <CiteGoneBanner cite={goneCite} onClose={onClearGoneCite} />}

          <QuestWatchNotice watch={watch} />
          <Plate as="header" tone="calm" cut="lg" className="gq-hud">
            <div className="gq-hud-main">
              <QuestSigilArt q={q} size={44} className="face" />
              <div className="gq-hud-titles">
                <div className="gq-head-status">
                  {isFirst && <FirstMark />}
                  {!decisionFirst && !releaseWarning && normProse(state) !== normProse(liveSummary.progress) && (
                    <Tag tone={effectiveTone} size="sm" pulse={effectiveTone === "run"} shape={effectiveTone === "bad" ? "repair" : effectiveTone === "you" ? "bolt" : "dot"}>
                      {state}
                    </Tag>
                  )}
                </div>
                <h1 ref={headingRef} tabIndex={-1} className="gq-title" {...questCiteAttr(q, { disabled: citeDisabled })}>{q.title}</h1>
                {priorityInHeading && priority}
                {showGets && (() => {
                  const getsPart = q.plan?.summary && normProse(getsText) === normProse(q.plan.summary) ? ["plan", "plan"] : q.built && normProse(getsText) === normProse(q.built) ? ["built", "what was built"] : ["asked", "what was asked"]
                  return <p className="gq-gets" {...questCiteAttr(q, { part: getsPart[0], where: `${qBase}, ${getsPart[1]}`, disabled: citeDisabled })}>{getsText}</p>
                })()}
                {q.joined !== undefined && (() => {
                  const into = allQuests?.find(o => o.n === q.joined)
                  const text = `Joined with quest ${q.joined}, which does it now.`
                  return <p className="gq-gets">{into ? <a className="gq-joined" href={`#w/${into.project}/quest/${into.id}`}>{text}</a> : text}</p>
                })()}
              </div>
            </div>
            {!decisionFirst && summary}
            {(() => {
              const firstLine = q.state !== "paused" && (isFirst || isMovedUp || (q.projectFirst && q.may)) && status.group === "wait" ? status.now : undefined
              const rawWhy = firstLine ?? glance.why
              if (!rawWhy) return null
              const reason = angelWords(rawWhy)
              if (releaseWarning && /^(?:it )?passed\b/i.test(reason)) return null
              const whyText = questEta && !firstLine ? reason.replace(/,\s*which is live in [^.]+\.?$/i, ".") : reason
              if (!firstLine) {
                const whyNorm = normProse(whyText)
                if (whyNorm && [liveSummary.blocker, liveSummary.progress].some(line => {
                  const shown = normProse(line)
                  return shown === whyNorm || shown === normProse(reason)
                })) return null
                if (canAct && glance.you) {
                  if (q.state === "asking") return null
                  const youNorm = normProse(angelWords(glance.you.text))
                  if (youNorm.includes(whyNorm) || whyNorm.includes(youNorm)) return null
                }
              }
              return <p className="gq-why-banner" data-tone={effectiveTone} data-first-sentence={(isFirst || isMovedUp) ? "true" : undefined} {...questCiteAttr(q, { part: "why", where: `${qBase}, status`, disabled: citeDisabled })}>{whyText}</p>
            })()}
            {!timingAfter && timing}
          </Plate>

          <div className="gq-board" data-has-battle={hasBattlefield || undefined}>
            <div className="gq-col-identity">
              {answeringHelp && <HelpAnswer quest={q} />}
              {openQuestions.map(item => (
                <QuestionCard key={item.id} question={item} quest={item === rejectQuestion ? q : questionContext} compact
                  owner={!guest} connected={connected} archived={!!locked} error={wrong} onAnswer={onAnswer} />
              ))}
              {q.undo && <TakeBack key={q.id} q={q} live={!!project?.live} canAct={canAct} tell={tell} />}

              {isGoLive ? (
                <GoLiveCard pushTarget={project?.live ? undefined : project?.branch} title={project?.live ? "Before go live" : "Before updating the repository"} quest={q} moves={goLiveMoves} onMove={onMove} expandedMoveId={composerMode === "change" ? "change" : undefined}
                  composer={composerMode === "change" ? (
                    <form className="gq-composer" onSubmit={e => {
                      e.preventDefault()
                      const text = goLiveDraft.trim()
                      if (!text) return
                      if (tell("say", text)) {
                        const sorted = sortsThroughGod(q) && q.help?.state !== "asked" && !q.help?.question
                        if (sorted) onSentAddition(hide(text).trim())
                        feel("send")
                        pushToast(sorted ? "Addition arrived, sorting now." : "Change sent to the Leader.", { tone: "run" })
                        onGoLiveDraft("")
                        onComposerMode(null)
                      }
                    }}>
                      <textarea className="gq-textarea" name="text" rows={3} autoFocus maxLength={8000} value={goLiveDraft}
                        onChange={e => onGoLiveDraft(e.target.value)} aria-label="What to change" placeholder="What should be different?"
                        onKeyDown={e => {
                          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit() }
                          else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onComposerMode(null) }
                        }} />
                      <div className="gq-composer-foot">
                        <Button type="submit" kind="main" size="sm" disabled={!goLiveDraft.trim()}>Send</Button>
                        <Button kind="quiet" size="sm" onClick={() => onComposerMode(null)}>Cancel</Button>
                      </div>
                    </form>
                  ) : undefined}
                />
              ) : !answeringHelp && showGenericYou && glance.you ? (
                <You text={repeatedDecision ? undefined : decision} moves={glance.you.moves.map(m => rejectPlan && m.id === "stop"
                  ? { ...m, asksFirst: false }
                  : { ...m, say: angelWords(m.say), tip: angelWords(m.tip) })}
                  onMove={m => rejectPlan && m.id === "stop" ? requestRejection(q) : onMove(m)} />
              ) : null}

              {(canAct || additions.length > 0) && <QuestOrders {...ordersProps} />}
              {decisionFirst && summary}
              {timingAfter && timing}
              {pastQuestions.length > 0 && <QuestDetails label={`${pastQuestions.length} past ${pastQuestions.length === 1 ? "question" : "questions"}`}>
                {pastQuestions.map(item => (
                  <QuestionCard key={item.id} question={item} quest={q} compact
                    owner={!guest} connected={connected} archived={!!locked} error={wrong} onAnswer={onAnswer} />
                ))}
              </QuestDetails>}
              {q.state === "asking" && planSection}
              {q.state === "asking" && tasks.some(t => t.role !== "scout") && <PlanProofs q={q} tasks={tasks} citeDisabled={citeDisabled} />}
            </div>

            <div className="gq-col-pulse">
              {hasPulse && (
                <div className="gq-pulse-stack">
                  <QuestNow items={glance.now} hero={hero} now={clockNow} actionFor={nowAction} />
                  <QuestLeft items={left} nowItems={glance.now} tasks={tasks} nothingToDo={canAct && !glance.you} actionFor={leftAction} />
                </div>
              )}
              <QuestFindings quest={q} wounds={buildWounds(q, tasks).filter(w => !guest || w.weight === "must")} />
              {hasBattlefield && (
                <div className="gq-col-battle">
                  <QuestDetails label="Parts and verification" open={workDetailsOpen} reveal={activeCiteJumpSeq}>
                    {showFight && (
                      <JudgeFight onMark={markProof} q={q} tasks={tasks} project={project} laterQuest={laterQuest}
                        laterHref={laterQuest ? `#${questPath(laterQuest)}` : undefined} guest={guest} canAct={canAct}
                        citeDisabled={citeDisabled} citeOpen={fightCiteOpen} flashed={flashed} now={clockNow} place={place}
                        scope={scope} tell={tell} onSelectTask={onSelectPart} onTry={onTry} />
                    )}
                    {proofSection}
                    {tasks.length > 0 && (
                      <PartsMap onMark={markProof} q={q} project={project} tasks={tasks} citeDisabled={citeDisabled} guest={guest}
                        now={clockNow} scope={scope} place={place} taskCounts={taskCounts} selectedId={selectedTaskId}
                        onSelect={onSelectTask} showDoneMap={showDoneMap} onToggleDoneMap={onToggleDoneMap}
                        flashedTaskId={flashed?.startsWith("task:") ? flashed.slice(5) : undefined} />
                    )}
                  </QuestDetails>
                </div>
              )}

              <QuestDetails label="Steps and timing">
                <StepBreakdown stepList={stepList} questEta={questEta} guest={guest} />
              </QuestDetails>
              {releaseGoalSection}
              {showStandaloneShots && <QuestDetails label="Pictures"><ProofShots shots={looseShots} label="Pictures" onMark={markProof} /></QuestDetails>}
            </div>

            <div className="gq-col-stack">
              {!priorityInHeading && priority}
              {q.state !== "asking" && planSection}
              {milestones}
              {askedSection}
              {devDetailsSection}
            </div>
          </div>
        </div>
      </div>
      <TipAnnouncer /><ToastStack /><KeysHelp />
    </main>
  )
}
