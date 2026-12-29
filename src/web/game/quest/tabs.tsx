/** Shared quest navigation and the Agents, Changes and Proof panels. */
import { keepQuestEditorVisible } from "./answer-viewport.ts"
import type { KeyboardEvent, ReactNode, RefObject } from "react"
import type { AgentRun, Leader, Project, Quest, Task } from "../../../types.ts"
import { AgentList } from "../../agent.tsx"
import type { ChangesInitial, ChangesLoader } from "../../changes.tsx"
import { CiteGoneBanner, questCiteAttr, type CiteTarget } from "../../cite.tsx"
import { ChangeCount, LazyChangesView } from "../../diff-lazy.tsx"
import { order } from "../../live.ts"
import { Markdown } from "../../markdown.tsx"
import { agentHref, changesHref, type PlaceFn, type PlaceScope } from "../../places.ts"
import type { TaskChangeCount } from "../../tasks.tsx"
import { questPath, WorkspaceLogo } from "../../ui.tsx"
import { JudgeFight, otherShots, ProofEntry, ProofShots, shouldShowJudgeFight, type FightCiteOpen, type TryTarget } from "../fight.tsx"
import { Button, Glyph, KeysHelp, Plate, Tag, TipAnnouncer, ToastStack } from "../kit.tsx"
import { TaskEvidence, taskEvidence } from "../task-evidence.tsx"
import { QuestDetails } from "../quest-summary.tsx"
import { QuestWatchButton, type QuestWatchController } from "./watch.tsx"
import { ProofOverview } from "./proof-overview.tsx"
import type { Tone } from "../types.ts"
import { deliveryLabel } from "../delivery.ts"
import { angelWords, parseChangesTarget, type QuestTab, type TaskWithChecks } from "./helpers.ts"

export function QuestTabsBar({
  tabs,
  activeTab,
  tabBaseId,
  panelId,
  tabRefs,
  questChanges,
  isPending,
  onSwitchTab,
  onTabKeyDown,
}: {
  tabs: readonly { id: QuestTab; label: string }[]
  activeTab: QuestTab
  tabBaseId: string
  panelId: string
  tabRefs: RefObject<Partial<Record<QuestTab, HTMLButtonElement | null>>>
  questChanges?: TaskChangeCount
  isPending: boolean
  onSwitchTab: (next: QuestTab) => void
  onTabKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void
}) {
  return (
    <div className="qp-tabs-bar" data-pending={isPending || undefined}>
      <div className="qp-tabs gk-tabs" role="tablist" aria-label="Quest sections" onKeyDown={onTabKeyDown}>
        {tabs.map(t => {
          const selected = activeTab === t.id
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              className="gk-tab"
              ref={el => { tabRefs.current[t.id] = el }}
              data-tone="calm"
              id={`${tabBaseId}-tab-${t.id}`}
              data-tab={t.id}
              aria-selected={selected}
              aria-controls={panelId}
              tabIndex={selected ? 0 : -1}
              onClick={() => onSwitchTab(t.id)}
            >
              <span>{t.label}</span>
              {t.id === "changes" && questChanges && questChanges.files > 0 && (
                <ChangeCount added={questChanges.added} removed={questChanges.removed} />
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function QuestHeader({
  tabsBar,
  q,
  project,
  scopeName,
  backLabel,
  backShort,
  effectiveTone,
  glanceState,
  watch,
  onOpenChat,
  onBack,
}: {
  tabsBar: ReactNode
  q: Quest
  project?: Project
  scopeName: string
  backLabel: string
  backShort: string
  effectiveTone: Tone
  glanceState?: string
  watch?: QuestWatchController
  onOpenChat?: () => void
  onBack: () => void
}) {
  const status = q.state === "delivered" ? deliveryLabel(q, project?.live) : glanceState && angelWords(glanceState)
  return (
    <header className="gq-live-nav gq-head-bar">
      <Button kind="quiet" size="sm" icon={<Glyph name="back" size={15} />} aria-label={backLabel} onClick={onBack}>
        {backShort}
      </Button>
      <span className="gq-crumb">
        {project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={18} />}
        {scopeName && <span className="gq-crumb-text">{scopeName}</span>}
        <span className="gq-crumb-num gk-num">#{q.n}</span>
      </span>
      {tabsBar}
      {status && (
        <Tag tone={effectiveTone} size="sm" shape={effectiveTone === "bad" ? "repair" : effectiveTone === "you" ? "bolt" : "dot"}>
          {status}
        </Tag>
      )}
      {watch && <QuestWatchButton watch={watch} />}
      {onOpenChat && (
        <Button kind="quiet" size="sm" className="gq-chat-entry-btn" icon={<Glyph name="chat" size={14} />} onClick={onOpenChat}>
          Chat
        </Button>
      )}
    </header>
  )
}

export function QuestNonQuestTab({
  mainRef,
  headingRef,
  panelId,
  activeTabId,
  activeTab,
  header,
  q,
  qBase,
  here,
  scope,
  project,
  tasks,
  hero,
  laterQuest,
  rounds,
  locked,
  guest,
  canAct,
  citeDisabled,
  fightCiteOpen,
  flashed,
  clockNow,
  place,
  target,
  goneCite,
  onClearGoneCite,
  proofSection,
  proofTabSection,
  proofRevealSeq,
  openProofKeys,
  proofOutputs,
  agents,
  loadAgents,
  changesLoad,
  changesInitial,
  markProof,
  tell,
  onRestore,
  navigate,
  onSelectTaskForQuest,
  onSwitchTab,
  onTry,
}: {
  mainRef: RefObject<HTMLElement | null>
  headingRef: RefObject<HTMLHeadingElement | null>
  panelId: string
  activeTabId: string
  activeTab: Exclude<QuestTab, "quest">
  header: ReactNode
  q: Quest
  qBase: string
  here: PlaceScope
  scope?: PlaceScope
  project?: Project
  tasks: Task[]
  hero?: Leader
  laterQuest?: Quest
  rounds: readonly { verdict: string }[]
  locked?: boolean
  guest?: boolean
  canAct: boolean
  citeDisabled: boolean
  fightCiteOpen?: FightCiteOpen
  flashed?: string
  clockNow: number
  place?: PlaceFn
  target?: string
  goneCite?: CiteTarget
  onClearGoneCite: () => void
  proofSection: ReactNode
  proofTabSection?: ReactNode
  proofRevealSeq?: number
  openProofKeys?: ReadonlySet<string>
  proofOutputs?: Readonly<Record<string, string>>
  agents?: readonly AgentRun[]
  loadAgents?: (questId: string, signal?: AbortSignal) => Promise<AgentRun[]>
  changesLoad?: Partial<ChangesLoader>
  changesInitial?: ChangesInitial
  markProof?: (file: File) => true | string | Promise<true | string>
  tell: (what: string, text?: string) => boolean
  onRestore?: () => void
  navigate: (href: string) => void
  onSelectTaskForQuest: (taskId: string) => void
  onSwitchTab: (next: QuestTab) => void
  onTry: (t: TryTarget) => void
}) {
  const changesParsed = activeTab === "changes" ? parseChangesTarget(here, q.id, target) : undefined
  const laterFindings = (q.findings ?? []).filter(f => f.weight === "later" && f.open)
  const checkedTasks = tasks.map((t: TaskWithChecks) => ({ t, entries: taskEvidence(t) }))
    .filter(({ t, entries }) => entries.length || t.checks?.length)
  const hasPassedRound = rounds.some(r => r.verdict === "passed")
  const hasStandaloneEvidence = !!q.evidence?.length && !hasPassedRound && !shouldShowJudgeFight(q)
  const allShots = otherShots(q, tasks)
  const hasAnyProof = !!proofSection || shouldShowJudgeFight(q) || hasStandaloneEvidence || checkedTasks.length > 0 || laterFindings.length > 0 || allShots.length > 0

  return (
    <main
      ref={mainRef}
      className="gq-page"
      data-quest={q.id}
      data-state={q.state}
      data-tab={activeTab}
    >
      {header}
      <div ref={keepQuestEditorVisible} className="gq-scroll">
        <div
          id={panelId}
          role="tabpanel"
          aria-labelledby={activeTabId}
          className="gq-shell"
          data-wide={activeTab === "changes" || undefined}
        >
          {locked && (
            <Plate tone="wait" cut="sm" className="gq-archived" role="status">
              <p>This workspace is archived. Nothing runs.</p>
              <Button kind="main" size="sm" onClick={onRestore ?? (() => order("project", { id: q.project, archived: false }))}>
                Bring it back
              </Button>
            </Plate>
          )}

          {goneCite && <CiteGoneBanner cite={goneCite} onClose={onClearGoneCite} />}

          {activeTab === "agents" && (
            <section
              className="qp-section qp-agents-tab"
              aria-label="Agents"
              data-target="threads"
              data-flash={flashed === "threads" || undefined}
            >
              <div className="qp-section-head">
                <h1 ref={headingRef} tabIndex={-1}>Agents</h1>
                <small>{q.title}</small>
              </div>
              <AgentList
                questId={q.id}
                agents={agents}
                tasks={tasks}
                hero={hero}
                scope={scope}
                now={clockNow}
                loadAgents={loadAgents}
              />
            </section>
          )}

          {activeTab === "changes" && changesParsed && (
            <section className="qp-changes-tab" aria-label="Changes">
              <LazyChangesView
                questId={q.id}
                projectId={project?.id}
                questN={q.n}
                citeDisabled={citeDisabled}
                view={changesParsed.view}
                path={changesParsed.path}
                line={changesParsed.line}
                onPlace={(nextView, nextPath) => navigate(changesHref(here, q.id, nextView, nextPath))}
                now={clockNow}
                load={changesLoad}
                initial={changesInitial}
              />
            </section>
          )}

          {activeTab === "proof" && (
            <div className="qp-proof-tab">
              <ProofOverview
                quest={q}
                project={project}
                tasks={tasks}
                headingRef={headingRef}
                onQuest={() => onSwitchTab("quest")}
                citeDisabled={citeDisabled}
                citeRevealSeq={proofRevealSeq}
                openProofKeys={openProofKeys}
                proofOutputs={proofOutputs}
                onMark={markProof}
              />
              {!hasAnyProof && <p className="gq-dim">Checks and evidence appear here as the quest runs.</p>}
              {(proofTabSection ?? proofSection) && (
                <QuestDetails label="Proof checks and output" open={!!proofRevealSeq} reveal={proofRevealSeq}>
                  {proofTabSection ?? proofSection}
                </QuestDetails>
              )}

              {shouldShowJudgeFight(q) && (
                <QuestDetails label="Angel review and evidence" open={!!fightCiteOpen || /^(?:evidence|rounds|shots|later|result)$/.test(target ?? "")} reveal={fightCiteOpen?.seq}>
                  <JudgeFight
                    q={q}
                    tasks={tasks}
                    project={project}
                    laterQuest={laterQuest}
                    laterHref={laterQuest ? `#${questPath(laterQuest)}` : undefined}
                    guest={guest}
                    canAct={canAct}
                    citeDisabled={citeDisabled}
                    citeOpen={fightCiteOpen}
                    defaultProofOpen={target === "shots" || target === "evidence" || target === "result"}
                    onMark={markProof}
                    flashed={flashed}
                    now={clockNow}
                    place={place}
                    scope={scope}
                    tell={tell}
                    onSelectTask={taskId => {
                      onSelectTaskForQuest(taskId)
                      onSwitchTab("quest")
                    }}
                    onTry={onTry}
                  />
                </QuestDetails>
              )}

              {!shouldShowJudgeFight(q) && !!q.evidence?.length && (
                <QuestDetails label="What the Angel saw" open={target === "evidence" || !!fightCiteOpen} reveal={fightCiteOpen?.seq}>
                  <Plate
                    as="section"
                    tone="calm"
                    cut="md"
                    aria-label="What the Angel saw"
                    data-target="evidence"
                    data-flash={flashed === "evidence" || flashed === "result" || undefined}
                  >
                    <h2>What the Angel saw</h2>
                    <div
                      className="jf-proof-list"
                      {...questCiteAttr(q, { part: "evidence", where: `${qBase}, evidence of the Angel`, disabled: citeDisabled })}
                    >
                      {q.evidence.map((ev, i) => (
                        <ProofEntry key={i} text={ev} place={place} />
                      ))}
                    </div>
                  </Plate>
                </QuestDetails>
              )}

              {checkedTasks.length > 0 && (
                <QuestDetails label="Task commands and checks" open={target === "checks"} reveal={fightCiteOpen?.seq}>
                  <Plate
                    as="section"
                    tone="calm"
                    cut="md"
                    aria-label="Commands and checks"
                    data-target="checks"
                    data-flash={flashed === "checks" || undefined}
                  >
                    <h2>Commands and checks</h2>
                    <ol className="qp-proof-checks">
                      {checkedTasks.map(({ t, entries }) => {
                        const tc = t.checks
                        return (
                          <li key={t.id} className="qp-proof-check">
                            <div className="qp-proof-check-head">
                              <b>Part {t.n}: {t.title}</b>
                              <div className="qp-proof-check-links">
                                {scope && t.check?.thread && <a className="agent-open" href={agentHref(scope, q.id, t.check.thread)}>Open the check</a>}
                                {scope && !t.check?.thread && t.run?.thread && <a className="agent-open" href={agentHref(scope, q.id, t.run.thread)}>Open</a>}
                              </div>
                            </div>
                            <TaskEvidence entries={entries} place={place} />
                            {!!tc?.length && (
                              <ul className="qp-proof-cmds">
                                {tc.map((c, idx) => (
                                  <li key={idx} className="qp-proof-cmd">
                                    <div className="qp-proof-cmd-what"><Markdown text={c.what} place={place} /></div>
                                    {c.saw && <div className="qp-proof-cmd-saw"><Markdown text={c.saw} place={place} /></div>}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </li>
                        )
                      })}
                    </ol>
                  </Plate>
                </QuestDetails>
              )}

              {!shouldShowJudgeFight(q) && laterFindings.length > 0 && (
                <QuestDetails label="Optional findings" open={target === "later" || !!fightCiteOpen} reveal={fightCiteOpen?.seq}>
                  <Plate
                    as="section"
                    tone="calm"
                    cut="md"
                    aria-label="Small things left"
                    data-target="later"
                    data-flash={flashed === "later" || undefined}
                  >
                    <h2>Small things left</h2>
                    <ul
                      className="gq-list"
                      {...questCiteAttr(q, { part: "later", where: `${qBase}, small things left`, disabled: citeDisabled })}
                    >
                      {laterFindings.map(f => <li key={f.n} data-finding={f.n}><Markdown text={f.text} place={place} /></li>)}
                    </ul>
                    {canAct && (q.state === "going" || q.state === "delivered") && q.laterQuest === undefined && (
                      <div className="gq-orders">
                        <Button kind="quiet" size="sm" onClick={() => tell("later")}>Make a quest of it</Button>
                      </div>
                    )}
                    {q.laterQuest !== undefined && (
                      <p className="gq-dim">
                        {laterQuest
                          ? <>Made into <a href={`#${questPath(laterQuest)}`}>Quest {q.laterQuest}</a>.</>
                          : <>Made into Quest {q.laterQuest}.</>}
                      </p>
                    )}
                  </Plate>
                </QuestDetails>
              )}

              {!shouldShowJudgeFight(q) && allShots.length > 0 && (
                <QuestDetails label="Pictures" open={target === "shots"} reveal={fightCiteOpen?.seq}>
                  <Plate
                    as="section"
                    tone="calm"
                    cut="md"
                    aria-label="Pictures"
                    data-target="shots"
                    data-flash={flashed === "shots" || undefined}
                  >
                    <ProofShots shots={allShots} label="Pictures" onMark={markProof} />
                  </Plate>
                </QuestDetails>
              )}
            </div>
          )}
        </div>
      </div>

      <TipAnnouncer />
      <ToastStack />
      <KeysHelp />
    </main>
  )
}
