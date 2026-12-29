/** Quest page collapsible sections (Plan, Asked, Developer Details) and tab navigation chrome. */
import { can } from "../../../rights.ts"
import { isMultiRepo, isMultiRepoQuest } from "../../../repos.ts"
import { partialNote, type Status } from "../../../status.ts"
import type { TimelineItem } from "../../../quest-timeline.ts"
import type { Leader, Media, Project, Quest, Task, Tavern, User } from "../../../types.ts"
import { questCiteAttr } from "../../cite.tsx"
import { feel } from "../../effects/feel.ts"
import { Icon } from "../../icons.tsx"
import { Markdown } from "../../markdown.tsx"
import { QuestModels } from "../../model-places.tsx"
import { agentHref, changesHref, type PlaceFn, type PlaceScope } from "../../places.ts"
import { clock, day, isShortCheck, span } from "../../ui.tsx"
import { formatModel } from "../../way.tsx"
import { Attachment } from "../chat.tsx"
import { Button, Glyph, Plate, pushToast, Tag } from "../kit.tsx"
import { NotesList } from "../notes.tsx"
import { questRepoEntries, repoBrowseUrl, repoCommitUrl, safeLiveUrl } from "../repo-ui.ts"
import { QuestAttributionList } from "./attribution.tsx"
import { normProse, parseNoteTarget } from "./helpers.ts"
import { QuietDevLine, type DevChip } from "./pulse.tsx"
import { CleanLeftOver, FoldText, FoldWords, Hardness, RunElapsed } from "./shared.tsx"

export type QuestTimelineData = {
  items: TimelineItem[]
  legacy: boolean
  partial: boolean
  undatedFound: string[]
}

export function QuestPlanSection({
  q,
  qBase,
  getsText,
  canAct,
  status,
  citeDisabled,
  flashed,
  place,
  planOpen,
  onTogglePlan,
}: {
  q: Quest
  qBase: string
  getsText: string
  canAct: boolean
  status: Status
  citeDisabled: boolean
  flashed?: string
  place?: PlaceFn
  planOpen: boolean
  onTogglePlan: (open: boolean) => void
}) {
  if (q.small || !q.plan) return null
  const plan = q.plan
  if (!(plan.summary || plan.assumed?.length || plan.risks?.length || plan.tests?.length)) return null
  return (
    <details
      className="gq-fold"
      data-target="plan"
      data-flash={flashed === "plan" || undefined}
      open={planOpen || undefined}
      onToggle={e => {
        const next = e.currentTarget.open
        if (next !== planOpen) {
          onTogglePlan(next)
          feel(next ? "open" : "close")
        }
      }}
    >
      <summary className="gq-fold-head">
        <span className="gq-fold-left">
          <Glyph name="down" size={14} className="gq-fold-chev" />
          <span className="gq-fold-title">Plan</span>
          {q.state === "asking" && canAct && status.needs && <Tag tone="you" shape="bolt">Review</Tag>}
        </span>
        {plan.hard !== undefined && <Hardness value={plan.hard} />}
      </summary>
      <div className="gq-fold-body">
        {plan.summary &&
          (normProse(plan.summary) !== normProse(getsText) ||
            (!plan.assumed?.length && !plan.risks?.length && !plan.tests?.length)) && (
          <div
            className="gq-plan-summary"
            {...questCiteAttr(q, { part: "plan", where: `${qBase}, plan`, disabled: citeDisabled })}
          >
            <Markdown output text={plan.summary} place={place} />
          </div>
        )}
        {!!plan.assumed?.length && (
          <div className="gq-sub">
            <h3>Taken for granted</h3>
            <ul
              className="gq-list"
              {...questCiteAttr(q, { part: "plan", where: `${qBase}, plan`, disabled: citeDisabled })}
            >
              {plan.assumed.map((x, i) => <li key={i}><Markdown text={x} place={place} /></li>)}
            </ul>
          </div>
        )}
        {!!plan.risks?.length && (
          <div className="gq-sub">
            <h3>Risks</h3>
            <ul
              className="gq-list"
              {...questCiteAttr(q, { part: "plan", where: `${qBase}, plan`, disabled: citeDisabled })}
            >
              {plan.risks.map((x, i) => <li key={i}><Markdown text={x} place={place} /></li>)}
            </ul>
          </div>
        )}
        {!!plan.tests?.length && (
          <div className="gq-sub">
            <h3>Tests</h3>
            <ul
              className="gq-list"
              {...questCiteAttr(q, { part: "plan", where: `${qBase}, plan`, disabled: citeDisabled })}
            >
              {plan.tests.map((x, i) => <li key={i}><Markdown text={x} place={place} /></li>)}
            </ul>
          </div>
        )}
      </div>
    </details>
  )
}

export function QuestAskedSection({
  q,
  qBase,
  tasks,
  users,
  media,
  citeDisabled,
  askedOpen,
  place,
  markProof,
}: {
  q: Quest
  qBase: string
  tasks: Task[]
  users: User[]
  media: Media[]
  citeDisabled: boolean
  askedOpen: boolean
  place?: PlaceFn
  markProof?: (file: File) => true | string | Promise<true | string>
}) {
  const visibleUserIds = new Set<string>()
  for (const u of users) {
    if (u.name.trim()) visibleUserIds.add(u.id)
  }
  const attributedContributors = new Set<string>()
  let hasAttribution = false
  for (const row of q.attribution ?? []) {
    if (
      (row.role === "requester" || row.role === "creator" || row.role === "contributor")
      && visibleUserIds.has(row.by)
      && Number.isFinite(row.at)
      && !Number.isNaN(new Date(row.at).getTime())
    ) {
      hasAttribution = true
      if (row.role === "contributor") attributedContributors.add(row.by)
    }
  }
  if (!(q.goal || q.words?.length || q.media?.length || hasAttribution)) return null
  const askedCite = questCiteAttr(q, { part: "asked", where: `${qBase}, what was asked`, disabled: citeDisabled })
  return (
    <Plate as="section" tone="calm" cut="md" className="gq-asked" aria-label="What was asked" data-target="asked">
      <div className="gq-sec-head">
        <h2>What was asked</h2>
      </div>
      {hasAttribution && (
        <div className="gq-sub" data-target="attribution">
          <h3>Who</h3>
          <QuestAttributionList rows={q.attribution} users={users} />
        </div>
      )}
      {!!q.better?.length && (
        <div className="gq-sub" data-target="better">
          <h3>Improved</h3>
          {[...q.better].reverse().map((b, i) => {
            const by = b.by && !attributedContributors.has(b.by)
              ? users.find(u => u.id === b.by && u.name.trim())?.name
              : undefined
            return (
              <div key={`${b.at}:${i}`} className="gq-better">
                <FoldText text={b.text} limit={320} forceOpen={askedOpen} cite={askedCite} place={place} />
                {(by || (!b.from && b.words)) && (
                  <span className="gq-dim">{by ? `${by}${!b.from && b.words ? ": " : ""}` : ""}{b.from || !b.words ? "" : <>“{b.words.length > 160 ? `${b.words.slice(0, 160).trimEnd()}…` : b.words}”</>}</span>
                )}
              </div>
            )
          })}
          <h3>The wish before</h3>
        </div>
      )}
      {q.goal && (
        <div className="gq-goal">
          <FoldText text={q.wish ?? q.goal} limit={320} forceOpen={askedOpen} cite={askedCite} place={place} />
        </div>
      )}
      {!!q.words?.length && (
        <div className="gq-sub">
          <h3>{q.may && !can(q, "go") ? "The words" : "Your words"}</h3>
          <FoldWords words={q.words} forceOpen={askedOpen} cite={askedCite} />
        </div>
      )}
      {!!q.media?.length && (
        <div className="gq-sub">
          <h3>Files</h3>
          <ul className="gq-media">
            {q.media.map(id => {
              const runs = [
                ...(q.leader ? [{ who: "Leader", run: q.leader }] : []),
                ...tasks.flatMap(t => [
                  ...(t.run ? [{ who: `Part #${t.n}`, run: t.run }] : []),
                  ...(t.check ? [{ who: `Check #${t.n}`, run: t.check }] : []),
                ]),
                ...(q.judge ? [{ who: "Angel", run: q.judge }] : []),
                ...(q.short?.by && q.short.by.thread !== q.judge?.thread ? [{ who: "Angel", run: q.short.by }] : []),
              ]
              return <li key={id}><Attachment id={id} media={media.find(x => x.id === id)} questRuns={runs} onMark={markProof} /></li>
            })}
          </ul>
        </div>
      )}
    </Plate>
  )
}

export function QuestDevDetailsSection({
  devChips,
  q,
  qBase,
  tasks = [],
  project,
  hero,
  leaders,
  allQuests,
  me,
  visibleNotes,
  timeline,
  guest,
  locked,
  citeDisabled,
  flashed,
  clockNow,
  scope,
  place,
  knownThreadSet,
  target,
  canStartAnyway,
  hasRuns,
  hasShortJudge,
  hasLearned,
  hasTimeline,
  hasNotes,
  detailsOpen,
  onToggleDetails,
  notesOpen,
  onToggleNotes,
  tell,
}: {
  devChips: readonly DevChip[]
  q: Quest
  qBase: string
  tasks?: readonly Task[]
  project?: Project
  hero?: Leader
  leaders: Leader[]
  allQuests?: Quest[]
  me?: User
  visibleNotes: readonly Tavern[]
  timeline: QuestTimelineData
  guest?: boolean
  locked?: boolean
  citeDisabled: boolean
  flashed?: string
  clockNow: number
  scope?: PlaceScope
  place?: PlaceFn
  knownThreadSet: ReadonlySet<string>
  target?: string
  canStartAnyway: boolean
  hasRuns: boolean
  hasShortJudge: boolean
  hasLearned: boolean
  hasTimeline: boolean
  hasNotes: boolean
  detailsOpen: boolean
  onToggleDetails: (open: boolean) => void
  notesOpen: boolean
  onToggleNotes: (open: boolean) => void
  tell: (what: string, text?: string) => boolean
}) {
  return (
    <details
      className="gq-fold gq-dev-details"
      data-target="details"
      open={detailsOpen || undefined}
      onToggle={e => {
        const next = e.currentTarget.open
        if (next !== detailsOpen) {
          onToggleDetails(next)
          feel(next ? "open" : "close")
        }
      }}
    >
      <summary className="gq-fold-head">
        <span className="gq-fold-left">
          <Glyph name="down" size={14} className="gq-fold-chev" />
          <span className="gq-fold-title">Developer details</span>
        </span>
        <kbd className="gk-kbd" aria-hidden="true">d</kbd>
        <QuietDevLine chips={devChips} />
      </summary>
      {detailsOpen && (
        <div className="gq-fold-body gq-dev-body">
          {canStartAnyway && (
            <div className="gq-dev-block gq-start-anyway" data-target="anyway" data-flash={flashed === "anyway" || undefined}>
              <h3>Start anyway</h3>
              <p className="gq-dim">Continue without waiting for the quests it depends on. Tasks in this quest that change the same file still take turns.</p>
              <div className="gq-dev-act">
                <Button
                  kind="quiet"
                  size="sm"
                  onClick={() => {
                    if (tell("anyway")) pushToast("Start anyway sent.", { tone: "run" })
                  }}
                >
                  Start anyway
                </Button>
              </div>
            </div>
          )}

          {q.why && (
            <div className="gq-dev-block" data-target="why" data-flash={flashed === "why" || undefined}>
              <h3>Raw reason</h3>
              <div
                className="gq-raw-why"
                {...questCiteAttr(q, { part: "why", where: `${qBase}, status`, disabled: citeDisabled })}
              >
                <Markdown text={q.why} place={place} />
              </div>
            </div>
          )}

          {hasRuns && (
            <div className="gq-dev-block" data-target="threads" data-flash={flashed === "threads" || undefined}>
              <h3>Agents & servers</h3>
              <ul className="gq-threads">
                {q.leader && (
                  <li>
                    <b>{hero ? `Leader (${hero.name})` : "Leader"}</b>
                    <span>on {q.leader.server}</span>
                    <RunElapsed run={q.leader} now={clockNow} />
                    {q.leader.model && <code className="gk-mono" title={q.leader.model}>{formatModel(q.leader.model)}</code>}
                    {q.leader.branch && <code className="gk-mono">{q.leader.branch}</code>}
                    {scope && q.leader.thread && <a className="agent-open" href={agentHref(scope, q.id, q.leader.thread)}>Open</a>}
                  </li>
                )}
                {hasShortJudge && q.short?.by && (
                  <li>
                    <b>Angel{q.round > 0 ? `, round ${q.round}` : ""}</b>
                    <span>on {q.short.by.server}</span>
                    <RunElapsed run={q.short.by} now={clockNow} />
                    {q.short.by.model && <code className="gk-mono" title={q.short.by.model}>{formatModel(q.short.by.model)}</code>}
                    {q.short.by.branch && <code className="gk-mono">{q.short.by.branch}</code>}
                    {scope && q.short.by.thread && <a className="agent-open" href={agentHref(scope, q.id, q.short.by.thread)}>Open</a>}
                  </li>
                )}
                {q.judge && (
                  <li>
                    <b>{isShortCheck(q) ? "Helper, short check" : `Angel${q.round > 0 ? `, round ${q.round}` : ""}`}</b>
                    <span>on {q.judge.server}</span>
                    <RunElapsed run={q.judge} now={clockNow} />
                    {q.judge.model && <code className="gk-mono" title={q.judge.model}>{formatModel(q.judge.model)}</code>}
                    {q.judge.branch && <code className="gk-mono">{q.judge.branch}</code>}
                    {scope && q.judge.thread && <a className="agent-open" href={agentHref(scope, q.id, q.judge.thread)}>Open</a>}
                  </li>
                )}
              </ul>
            </div>
          )}

          <QuestModels q={q} project={project} locked={locked} owner={!guest} />

          {!guest && !q.may && project && (isMultiRepo(project) || isMultiRepoQuest(project, tasks, q)) ? (() => {
            const entries = questRepoEntries(project, q, tasks)
            return entries.length > 0 ? (
              <div className="gq-dev-block" data-target="commit" data-flash={flashed === "commit" || undefined}>
                <h3>Repositories</h3>
                <ul className="gq-repos-list" role="list">
                  {entries.map(entry => {
                    const browse = repoBrowseUrl(entry.repo.url)
                    const extCommit = entry.commit ? repoCommitUrl(entry.repo.url, entry.commit) : undefined
                    const liveHref = safeLiveUrl(entry.repo.live)
                    return (
                      <li key={entry.repo.id} className="gq-repo-row">
                        <div className="gq-repo-main">
                          <span className="gq-repo-name">
                            <Icon name="repo" size={13} />
                            <span>{entry.repo.name}</span>
                          </span>
                          <Tag tone="calm"><Icon name="branch" size={11} /> {entry.branch ?? entry.repo.branch}</Tag>
                          {entry.taskCount > 0 && (
                            <span className="gq-dim gk-num">
                              {entry.doneCount}/{entry.taskCount} {entry.taskCount === 1 ? "part" : "parts"}
                            </span>
                          )}
                        </div>
                        <div className="gq-repo-links">
                          {entry.commit && (
                            scope ? (
                              <a className="qp-commit-link" href={changesHref(scope, q.id, entry.changesView)}>
                                <code className="gk-mono gq-commit-sha">{entry.commit.slice(0, 10)}</code>
                              </a>
                            ) : (
                              <code className="gk-mono gq-commit-sha">{entry.commit.slice(0, 10)}</code>
                            )
                          )}
                          {scope && (
                            <a className="agent-open" href={changesHref(scope, q.id, entry.changesView)}>Changes</a>
                          )}
                          {(extCommit ?? browse) && (
                            <a
                              className="gq-repo-ext"
                              href={extCommit ?? browse}
                              target="_blank"
                              rel="noreferrer"
                              aria-label={extCommit ? `Open ${entry.repo.name} commit on Git host` : `Open ${entry.repo.name} on Git host`}
                            >
                              <Icon name="out" size={12} />
                              <span>{extCommit ? "Commit" : "Repo"}</span>
                            </a>
                          )}
                          {liveHref && (
                            <a className="gq-repo-ext" href={liveHref} target="_blank" rel="noreferrer">
                              <Icon name="out" size={12} />
                              <span>Live</span>
                            </a>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ) : null
          })() : q.commit && (
            <div className="gq-dev-block gq-commit-row" data-target="commit" data-flash={flashed === "commit" || undefined}>
              <h3>Commit</h3>
              <div className="gq-fact-repo">
                {scope ? (
                  <a className="qp-commit-link" href={changesHref(scope, q.id, "quest")}>
                    <code className="gk-mono gq-commit-sha">{q.commit}</code>
                  </a>
                ) : (
                  <code className="gk-mono gq-commit-sha">{q.commit}</code>
                )}
                {!guest && !q.may && project?.url && repoCommitUrl(project.url, q.commit) && (
                  <a className="gq-repo-ext" href={repoCommitUrl(project.url, q.commit)} target="_blank" rel="noreferrer" aria-label="Open commit on Git host">
                    <Icon name="out" size={12} />
                  </a>
                )}
              </div>
            </div>
          )}

          <CleanLeftOver q={q} guest={guest} citeDisabled={citeDisabled} scope={scope} knownThreads={knownThreadSet} />

          {hasLearned && q.learned && (
            <div className="gq-dev-block" data-target="learned" data-flash={flashed === "learned" || undefined}>
              <h3>What was learned</h3>
              {q.learned.memory.length > 0 && (
                <div className="gq-sub">
                  <h4>Memory</h4>
                  <ul
                    className="gq-list"
                    {...questCiteAttr(q, { part: "learned", where: `${qBase}, learned`, disabled: citeDisabled })}
                  >
                    {q.learned.memory.map((m, i) => <li key={i}><Markdown text={m} place={place} /></li>)}
                  </ul>
                </div>
              )}
              {q.learned.skills.length > 0 && (
                <div className="gq-sub">
                  <h4>Skills</h4>
                  <ul
                    className="gq-skills"
                    {...questCiteAttr(q, { part: "learned", where: `${qBase}, learned`, disabled: citeDisabled })}
                  >
                    {q.learned.skills.map((s, i) => (
                      <li key={i}>
                        <b>{s.name}</b>
                        <Markdown text={s.text} place={place} />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {q.plan?.hard !== undefined && (
            <div className="gq-dev-block gq-hard-row" data-target="hardness" data-flash={flashed === "hardness" || undefined}>
              <h3>Difficulty</h3>
              <Hardness value={q.plan.hard} />
            </div>
          )}

          {hasNotes && (
            <details
              className="gq-fold gq-notes-fold"
              data-target="notes"
              data-flash={flashed === "notes" || undefined}
              open={notesOpen || undefined}
              onToggle={e => {
                const next = e.currentTarget.open
                if (next !== notesOpen) {
                  onToggleNotes(next)
                  feel(next ? "open" : "close")
                }
              }}
            >
              <summary className="gq-fold-head">
                <span className="gq-fold-left">
                  <Glyph name="down" size={14} className="gq-fold-chev" />
                  <span className="gq-fold-title">Notes</span>
                </span>
                <span className="gq-sec-sub gk-num">{visibleNotes.length}</span>
              </summary>
              {notesOpen && (
                <div className="gq-fold-body">
                  <NotesList
                    entries={visibleNotes}
                    leaders={leaders}
                    quests={allQuests ?? [q]}
                    me={me}
                    chosen={parseNoteTarget(target)}
                    flashed={flashed?.startsWith("note:") ? flashed.slice(5) : undefined}
                    ariaLabel="Quest notes"
                  />
                </div>
              )}
            </details>
          )}

          {hasTimeline && (
            <div className="gq-dev-block" data-target="timeline" data-flash={flashed === "timeline" || undefined}>
              <div className="gq-sec-head">
                <h3>Timeline</h3>
                {timeline.legacy && <small className="gq-dim">From saved runs</small>}
              </div>
              {timeline.partial && <p className="gq-partial-note">{partialNote}</p>}
              {timeline.items.length > 0 && (
                <ol
                  className="gq-timeline"
                  {...questCiteAttr(q, { part: "timeline", where: `${qBase}, timeline`, disabled: citeDisabled })}
                >
                  {timeline.items.map((item, i) => {
                    const prev = timeline.items[i - 1]
                    const newDay = !prev || new Date(prev.at).toDateString() !== new Date(item.at).toDateString()
                    const delta = prev ? item.at - prev.at : 0
                    return (
                      <li
                        key={item.key}
                        className="gq-tl-item"
                        data-kind={item.kind}
                        data-decision-action={item.decision?.rawAction}
                      >
                        {newDay && <p className="gq-tl-day"><span>{day(item.at)}</span></p>}
                        <div className="gq-tl-row">
                          <i className="gq-tl-dot" aria-hidden="true" />
                          <div className="gq-tl-body">
                            <p className="gq-tl-time gk-num">
                              <time dateTime={new Date(item.at).toISOString()}>
                                {item.decision?.timeLabel || clock(item.at)}
                              </time>
                              {delta >= 1000 && <span className="gq-tl-gap">+{span(delta)}</span>}
                              {item.server && <span className="gq-tl-srv">on {item.server}</span>}
                            </p>
                            {item.decision ? (
                              <div className="gq-tl-decision" data-decision-role={item.decision.roleKey}>
                                <span className="gq-tl-actor">{item.decision.name}</span>
                                {item.decision.role && <span className="gq-tl-role">{item.decision.role}</span>}
                                <span className="gq-tl-what">{item.decision.action}</span>
                              </div>
                            ) : (
                              <p className="gq-tl-what">{item.whyPlain && item.why ? `${item.text}:` : item.text}</p>
                            )}
                            {item.plainWhy && <p className="gq-tl-plain">{item.plainWhy}</p>}
                            {item.why && (item.whyPlain
                              ? <p className="gq-tl-note">{item.why}</p>
                              : <div className="gq-tl-why"><Markdown text={item.why} place={place} /></div>)}
                          </div>
                        </div>
                      </li>
                    )
                  })}
                </ol>
              )}
              {timeline.legacy && timeline.undatedFound.length > 0 && (
                <div className="gq-sub">
                  <h4>Earlier Angel rounds</h4>
                  <ul
                    className="gq-list"
                    {...questCiteAttr(q, { part: "timeline", where: `${qBase}, timeline`, disabled: citeDisabled })}
                  >
                    {timeline.undatedFound.map((f, i) => <li key={i}><Markdown text={f} place={place} /></li>)}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </details>
  )
}
