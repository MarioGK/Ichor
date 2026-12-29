/** Live Victory Mode layout for a delivered quest. */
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
import { folderHref, questPath, WorkspaceLogo } from "../../ui.tsx"
import { VictoryHero, type FightCiteOpen, type TryTarget } from "../fight.tsx"
import { deliveryLabel } from "../delivery.ts"
import { Button, Glyph, KeysHelp, Plate, Tag, TipAnnouncer, ToastStack } from "../kit.tsx"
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
import { QuietDevLine, type DevChip } from "./pulse.tsx"
import { QuestAdditionsList, StepBreakdown } from "./shared.tsx"
import { QuestSummary } from "./summary.tsx"

const SkillDraftEditor = later(async () => (await import("../skill-draft.tsx")).SkillDraftEditor, "div")
import { QuestWatchButton, QuestWatchNotice, type QuestWatchController } from "./watch.tsx"

export function QuestVictoryView({
  mainRef,
  headingRef,
  panelId,
  activeTabId,
  activeTab,
  tabsBar,
  q,
  me,
  qBase,
  tasks,
  allQuests,
  project,
  laterQuest,
  scopeName,
  backLabel,
  backShort,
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
  questSelfHref,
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
  devChips,
  stepList,
  milestones,
  questEta,
  releaseGoalSection,
  devDetailsSection,
  taskCounts,
  markProof,
  tell,
  onAnswer,
  onBack,
  onOpenChat,
  onRestore,
  onOpenDetails,
  onTry,
  watch,
}: {
  mainRef: RefObject<HTMLElement | null>
  headingRef: RefObject<HTMLHeadingElement | null>
  panelId: string
  activeTabId: string
  activeTab: QuestTab
  tabsBar: ReactNode
  q: Quest
  me?: User
  qBase: string
  tasks: Task[]
  allQuests?: Quest[]
  project?: Project
  laterQuest?: Quest
  scopeName: string
  backLabel: string
  backShort: string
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
  questSelfHref?: string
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
  devChips: readonly DevChip[]
  stepList: QuestStep[]
  milestones: ReactNode
  questEta?: QuestEta
  releaseGoalSection?: ReactNode
  devDetailsSection: ReactNode
  taskCounts?: Readonly<Record<number, TaskChangeCount>>
  markProof?: (file: File) => true | string | Promise<true | string>
  tell: (what: string, text?: string) => boolean
  onAnswer: (questionId: string, text: string) => boolean
  onBack: () => void
  onOpenChat?: () => void
  onRestore?: () => void
  onOpenDetails: () => void
  onTry: (t: TryTarget) => void
  watch: QuestWatchController
}) {
  const [skillDraftOpen, setSkillDraftOpen] = useState(false)
  const result = deliveryLabel(q, project?.live)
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
      {tabsBar}
      <div className="gq-scroll">
        <div id={panelId} role={guest ? undefined : "tabpanel"} aria-labelledby={guest ? undefined : activeTabId} className="gq-shell gq-victory-shell">
          {locked && !guest && (
            <Plate tone="wait" cut="sm" className="gq-archived" role="status">
              <p>This workspace is archived. Nothing runs.</p>
              <Button kind="main" size="sm" onClick={onRestore ?? (() => order("project", { id: q.project, archived: false }))}>
                Bring it back
              </Button>
            </Plate>
          )}

          {/* Single compact nav strip integrated above the lit Victory Hero */}
          <header className="gq-live-nav">
            <Button kind="quiet" size="sm" icon={<Glyph name="back" size={15} />} aria-label={backLabel} onClick={onBack}>
              {backShort}
            </Button>
            <span className="gq-crumb">
              {project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={18} />}
              <span className="gq-crumb-text">
                {scopeName}{scopeName ? " · " : ""}#{q.n}
              </span>
            </span>
            <Tag tone="run" size="md" shape="bolt">
              {result}
            </Tag>
            <QuestWatchButton watch={watch} />
            {onOpenChat && (
              <Button kind="quiet" size="sm" className="gq-chat-entry-btn" icon={<Glyph name="chat" size={14} />} onClick={onOpenChat}>
                Chat
              </Button>
            )}
          </header>

          <QuestWatchNotice watch={watch} />

          <QuestPriorityLine q={q} restricted={!!guest || q.may !== undefined} />
          <QuestDeadline key={q.id} legacyAt={watch.deadlineAt} q={q} me={me} guest={guest} locked={locked} readOnly connected={connected} now={clockNow} />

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

          {!q.report && <QuestSummary q={q} tasks={tasks} glance={glance} status={status} guest={guest} connected={connected} shown={[q.title]} variant="victory" />}
          {!q.report && <QuestJourney steps={stepList} progress={1} live={result === "Live"} />}
          <QuestTemplateOpen key={`tpl:${q.id}`} q={q} project={project} me={me} guest={guest} locked={locked} connected={connected} />
          <TakeBack key={q.id} q={q} live={!!project?.live} canAct={canAct} tell={tell} />

          {canMakeSkill && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-2)" }}>
              <Button kind="quiet" size="sm" data-make-skill="" icon={<Glyph name="file" size={14} />} aria-haspopup="dialog" aria-expanded={skillDraftOpen} onClick={() => setSkillDraftOpen(true)}>
                Make skill
              </Button>
            </div>
          )}

          {/* Victory mode returns early without QuestOrders, so additions render once here. */}
          {!guest && <QuestAdditionsList additions={additions} />}

          {!guest && q.planFile && (
            <a className="gk-btn gq-plan-file" data-kind="quiet" data-size="md" href={folderHref(q.planFile)}>
              <Glyph name="file" size={14} />
              <span className="gk-btn-label">Plan in the folder</span>
            </a>
          )}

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
                        projectName={undefined}
                        questHref={questSelfHref}
                        owner={!guest}
                        connected={connected}
                        archived={!!locked}
                        error={wrong}
                        onAnswer={onAnswer}
                      />
                    ))}
                  </div>
                )}
                {!guest && <QuietDevLine chips={devChips} onOpen={onOpenDetails} />}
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
