/** Live Victory Mode layout for a delivered quest. */
import { keepQuestEditorVisible } from "./answer-viewport.ts"
import { useEffect, useState, type ReactNode, type RefObject } from "react"
import type { QuestEta, QuestStep, Status } from "../../../status.ts"
import type { Project, Quest, Task, User } from "../../../types.ts"
import { CiteGoneBanner, questCiteAttr, type CiteOpenRequest, type CiteTarget } from "../../cite.tsx"
import { feel } from "../../effects/feel.ts"
import { order } from "../../live.ts"
import type { PlaceFn, PlaceScope } from "../../places.ts"
import type { QuestAddition } from "../../quest.tsx"
import type { ReportFolds } from "../../report-body.tsx"
import { ReportView } from "../../report.tsx"
import type { TaskChangeCount } from "../../tasks.tsx"
import { folderHref, questPath } from "../../ui.tsx"
import { VictoryHero, type FightCiteOpen, type TryTarget } from "../fight.tsx"
import { deliveryLabel } from "../delivery.ts"
import { Button, Glyph, KeysHelp, Plate, TipAnnouncer, ToastStack } from "../kit.tsx"
import { later } from "../later.tsx"
import { QuestionCard } from "../question.tsx"
import { QuestTemplateOpen } from "../quest-template.tsx"
import { TakeBack } from "../takeback.tsx"
import type { QuestGlance } from "../types.ts"
import type { QuestTab } from "./helpers.ts"
import { QuestJourney } from "./journey.tsx"
import { PartsMap } from "./parts-map.tsx"
import { QuestDeadline } from "./deadline.tsx"
import { QuestPriorityLine } from "./priority.tsx"
import { QuestAdditionsList, StepBreakdown } from "./shared.tsx"
import { victoryHeadline } from "./summary.ts"
import { QuestSummary } from "./summary.tsx"

const SkillDraftEditor = later(async () => (await import("../skill-draft.tsx")).SkillDraftEditor, "div")
import { QuestWatchNotice, type QuestWatchController } from "./watch.tsx"

export function QuestVictoryView({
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
  project,
  laterQuest,
  summary,
  glance,
  status,
  locked,
  guest,
  canAct,
  canMakeSkill,
  citeDisabled,
  fightCiteOpen,
  flashed,
  clockNow,
  place,
  scope,
  connected,
  wrong,
  goneCite,
  onClearGoneCite,
  activeCiteJump,
  reportLookup,
  reportFolds,
  onRetryReport,
  additions,
  victoryMoreOpen,
  onToggleVictoryMore,
  selectedTaskId,
  onSelectTask,
  planSection,
  askedSection,
  proofSection,
  pastQuestions,
  stepList,
  milestones,
  questEta,
  releaseGoalSection,
  devDetailsSection,
  taskCounts,
  markProof,
  tell,
  onAnswer,
  onRestore,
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
  project?: Project
  laterQuest?: Quest
  summary: string
  glance?: QuestGlance
  status?: Status
  locked?: boolean
  guest?: boolean
  canAct: boolean
  canMakeSkill?: boolean
  citeDisabled: boolean
  fightCiteOpen?: FightCiteOpen
  flashed?: string
  clockNow: number
  place?: PlaceFn
  scope?: PlaceScope
  connected: boolean
  wrong?: string
  goneCite?: CiteTarget
  onClearGoneCite: () => void
  activeCiteJump?: { seq: number; req: CiteOpenRequest }
  reportLookup?: "loading" | "retry"
  reportFolds: RefObject<ReportFolds>
  onRetryReport: () => void
  additions: readonly QuestAddition[]
  victoryMoreOpen: boolean
  onToggleVictoryMore: (open: boolean) => void
  selectedTaskId: string | null
  onSelectTask: (id: string | null) => void
  planSection: ReactNode
  askedSection: ReactNode
  proofSection: ReactNode
  pastQuestions: NonNullable<Quest["questions"]>
  stepList: QuestStep[]
  milestones: ReactNode
  questEta?: QuestEta
  releaseGoalSection?: ReactNode
  devDetailsSection: ReactNode
  taskCounts?: Readonly<Record<number, TaskChangeCount>>
  markProof?: (file: File) => true | string | Promise<true | string>
  tell: (what: string, text?: string) => boolean
  onAnswer: (questionId: string, text: string) => boolean
  onRestore?: () => void
  onTry: (t: TryTarget) => void
  watch: QuestWatchController
}) {
  const [skillDraftOpen, setSkillDraftOpen] = useState(false)
  const result = deliveryLabel(q, project?.live)
  const heroHeadline = q.report ? undefined : victoryHeadline({ q, summary, glanceGets: glance?.gets, live: result === "Live", guest })
  useEffect(() => { setSkillDraftOpen(false) }, [q.id])

  return (
    <main
      ref={mainRef}
      className="gq-page gq-page-live"
      data-quest={q.id}
      data-state={q.state}
      data-tab={activeTab}
      data-guest={guest || undefined}
    >
      {header}
      <div ref={keepQuestEditorVisible} className="gq-scroll">
        <div id={panelId} role={guest ? undefined : "tabpanel"} aria-labelledby={guest ? undefined : activeTabId} className="gq-shell gq-victory-shell">
          {locked && !guest && (
            <Plate tone="wait" cut="sm" className="gq-archived" role="status">
              <p>This workspace is archived. Nothing runs.</p>
              <Button kind="main" size="sm" onClick={onRestore ?? (() => order("project", { id: q.project, archived: false }))}>
                Bring it back
              </Button>
            </Plate>
          )}

          <QuestWatchNotice watch={watch} />

          {/* The best second of the day: quest sigil lit up, what is new, Try it, proof, small beaten Angel */}
          {goneCite && <CiteGoneBanner cite={goneCite} onClose={onClearGoneCite} />}
          {q.report ? (
            <Plate as="section" tone="calm" cut="lg" className="gq-report">
              <h1
                ref={headingRef}
                tabIndex={-1}
                className="gq-title"
                {...questCiteAttr(q, { disabled: citeDisabled })}
              >
                {q.title}
              </h1>
              <QuestSummary q={q} tasks={tasks} glance={glance} status={status} guest={guest} connected={connected} shown={[q.title]} variant="victory" />
              {activeCiteJump && activeCiteJump.req.cite.quest === q.id && reportLookup === "loading" &&
                <p role="status">Finding the passage…</p>}
              {activeCiteJump && activeCiteJump.req.cite.quest === q.id && reportLookup === "retry" &&
                <div role="alert" className="report-body">Could not load the passage. <Button onClick={onRetryReport}>Retry</Button></div>}
              <ReportView
                quest={q.id}
                folds={reportFolds.current}
                report={q.report}
                canAct={canAct}
                tell={tell}
                cite={questCiteAttr(q, { part: "report", where: `${qBase}, report`, disabled: citeDisabled })}
                linkOf={n => {
                  const made = allQuests?.find(x => x.project === q.project && x.n === n)
                  return made && `#${questPath(made)}`
                }}
              />
            </Plate>
          ) : (
            <VictoryHero
              onMark={markProof}
              q={q}
              tasks={tasks}
              project={project}
              laterQuest={laterQuest}
              laterHref={laterQuest ? `#${questPath(laterQuest)}` : undefined}
              summary={summary}
              glanceGets={glance?.gets}
              guest={guest}
              canAct={canAct}
              citeDisabled={citeDisabled}
              citeOpen={fightCiteOpen}
              flashed={flashed}
              now={clockNow}
              headingRef={headingRef}
              place={place}
              scope={scope}
              tell={tell}
              onTry={onTry}
            />
          )}

          {!q.report && <QuestSummary q={q} tasks={tasks} glance={glance} status={status} guest={guest} connected={connected} shown={heroHeadline ? [q.title, heroHeadline] : [q.title]} variant="victory" />}
          {!q.report && <QuestJourney steps={stepList} progress={1} live={result === "Live"} />}
          <QuestDeadline key={q.id} legacyAt={watch.deadlineAt} q={q} me={me} guest={guest} locked={locked} readOnly connected={connected} now={clockNow} />
          <div className="gq-result-actions">
            <QuestTemplateOpen key={`tpl:${q.id}`} q={q} project={project} me={me} guest={guest} locked={locked} connected={connected} />
            {canMakeSkill && (
              <Button kind="quiet" size="sm" data-make-skill="" icon={<Glyph name="file" size={14} />} aria-haspopup="dialog" aria-expanded={skillDraftOpen} onClick={() => setSkillDraftOpen(true)}>
                Make skill
              </Button>
            )}
            {!guest && q.planFile && (
              <a className="gk-btn gq-plan-file" data-kind="quiet" data-size="md" href={folderHref(q.planFile)}>
                <Glyph name="file" size={14} />
                <span className="gk-btn-label">Plan in the folder</span>
              </a>
            )}
          </div>
          <TakeBack key={q.id} q={q} live={!!project?.live} canAct={canAct} tell={tell} />
          {!guest && <QuestAdditionsList additions={additions} />}
          <QuestPriorityLine q={q} restricted={!!guest || q.may !== undefined} />

          {!victoryMoreOpen && milestones}

          {releaseGoalSection}

          {/* Everything else cleanly folded */}
          <details
            className="gq-fold"
            open={victoryMoreOpen || undefined}
            onToggle={e => {
              const next = e.currentTarget.open
              if (next !== victoryMoreOpen) {
                onToggleVictoryMore(next)
                feel(next ? "open" : "close")
              }
            }}
          >
            <summary className="gq-fold-head">
              <span className="gq-fold-left">
                <Glyph name="down" size={14} className="gq-fold-chev" />
                <span className="gq-fold-title">{q.small ? "Parts & history" : "Parts, plan & history"}</span>
              </span>
              {tasks.length > 0 && <span className="gq-sec-sub gk-num">{tasks.length} {tasks.length === 1 ? "part" : "parts"}</span>}
            </summary>
            {victoryMoreOpen && (
              <div className="gq-fold-body gq-victory-more">
                {tasks.length > 0 && (
                  <PartsMap
                    onMark={markProof}
                    q={q}
                    project={project}
                    tasks={tasks}
                    citeDisabled={citeDisabled}
                    guest={guest}
                    now={clockNow}
                    scope={scope}
                    place={place}
                    taskCounts={taskCounts}
                    selectedId={selectedTaskId}
                    onSelect={onSelectTask}
                    showDoneMap={true}
                    onToggleDoneMap={() => {}}
                    flashedTaskId={flashed?.startsWith("task:") ? flashed.slice(5) : undefined}
                  />
                )}
                {planSection}
                {askedSection}
                {!q.report && proofSection}
                {pastQuestions.length > 0 && (
                  <div style={{ display: "grid", gap: "var(--space-2)" }}>
                    {pastQuestions.map(item => (
                      <QuestionCard
                        key={item.id}
                        question={item}
                        quest={q}
                        compact
                        owner={!guest}
                        connected={connected}
                        archived={!!locked}
                        error={wrong}
                        onAnswer={onAnswer}
                      />
                    ))}
                  </div>
                )}
                <StepBreakdown stepList={stepList} questEta={questEta} guest={guest} />
                {devDetailsSection}
              </div>
            )}
          </details>
        </div>
      </div>

      <TipAnnouncer />
      <ToastStack />
      <KeysHelp />
      {canMakeSkill && skillDraftOpen && (
        <SkillDraftEditor
          key={q.id}
          source={{ kind: "quest", id: q.id }}
          open={skillDraftOpen}
          onClose={() => setSkillDraftOpen(false)}
        />
      )}
    </main>
  )
}
