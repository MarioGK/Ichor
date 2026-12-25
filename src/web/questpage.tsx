/** A full page for one quest: state, the way, party, Judge rounds, goal, plan, tasks, evidence, learned things and time line. */
import { useEffect, useMemo, useRef } from "react"
import type { Happened, Leader, Project, Quest, Role, Room, Task, User } from "../types.ts"
import { Attachment } from "./chat.tsx"
import { order, useLeader, useLive, useProjectArchived, useTasks } from "./live.ts"
import { Markdown } from "./markdown.tsx"
import { LeftOver, Shots, TaskCheck, taskModel, Wants } from "./promises.tsx"
import { JudgeRounds, Orders, Party, Since, StateBand, Thread, Way } from "./quest.tsx"
import { clock, day, Face, folderHref, go, Icon, isShortCheck, mark, needs, span, words } from "./ui.tsx"
import { formatModel, RoleIcon, roleNames, taskStateWord } from "./way.tsx"

type TimelineItem = {
  key: string
  at: number
  order: number
  kind: Happened["what"]
  text: string
  why?: string
  whyPlain?: boolean
  server?: string
}

const hardWords = ["", "Trivial", "Light", "Steady", "Hard", "Heavy"]

function Hardness({ value }: { value: number }) {
  const n = Math.min(5, Math.max(1, Math.round(value)))
  return <span className="qp-hard" aria-label={`Hardness ${n} of 5: ${hardWords[n]}`}>
    <span className="qp-hard-pips" aria-hidden="true">
      {[1, 2, 3, 4, 5].map(i => <i key={i} data-on={i <= n || undefined} />)}
    </span>
    <span>{hardWords[n]} ({n}/5)</span>
  </span>
}

function buildTimeline(q: Quest, tasks: Task[], leaders: Leader[], users: User[], hero?: Leader): { items: TimelineItem[]; legacy: boolean; undatedFound: string[] } {
  const taskByN = new Map(tasks.map(t => [t.n, t]))
  const taskLabel = (n?: number) => {
    if (n === undefined) return "A task"
    const t = taskByN.get(n)
    return t ? `Task ${n}, ${t.title}` : `Task ${n}`
  }
  const whoName = (who?: string) => {
    if (!who) return undefined
    return leaders.find(l => l.id === who)?.name ?? users.find(u => u.id === who)?.name ?? who
  }

  if (q.events?.length) {
    const items: TimelineItem[] = q.events.map((e, i) => {
      const name = whoName(e.who)
      let text = ""
      let why = e.why
      let whyPlain = false
      switch (e.what) {
        case "posted": text = "Quest posted"; break
        case "taken": text = name ? `${name} took the quest` : "A Leader took the quest"; break
        case "leader": text = name ? `${name} started planning` : "Leader started planning"; break
        case "planned": text = "Plan ready"; break
        case "go": text = "You gave the Go"; break
        case "added": text = "You added a note"; whyPlain = true; break
        case "begun": text = `${taskLabel(e.n)} began`; break
        case "check": text = e.n !== undefined ? `Helper checked task ${e.n}` : "Helper check began"; break
        case "done": text = `${taskLabel(e.n)} is done`; break
        case "again":
          text = e.who === "judge" ? "Trial by the Judge runs again"
            : e.who === "leader" ? "Leader tries again"
            : e.who === "check" ? (e.n !== undefined ? `Check of task ${e.n} tries again` : "Helper check tries again")
            : `${taskLabel(e.n)} tries again`
          break
        case "lost":
          text = e.who === "leader" ? "Leader run ended without a result"
            : e.who === "judge" ? "Judge run ended without a result"
            : e.who === "check" ? (e.n !== undefined ? `Check of task ${e.n} ended without a result` : "Helper check ended without a result")
            : e.who === "task" ? `${taskLabel(e.n)} ended without a result`
            : "A run ended without a result"
          break
        case "judge": text = e.n ? `Trial by the Judge began, round ${e.n}` : "Trial by the Judge began"; break
        case "back": text = e.n ? `The Judge sent it back, round ${e.n}` : "The Judge sent it back"; break
        case "passed": text = e.n ? `The Judge passed it, round ${e.n}` : "The Judge passed it"; break
        case "pushing": text = "Pushing to main"; break
        case "delivered": text = "Delivered"; break
        case "stuck": text = "Stuck"; break
        case "paused": text = "Paused"; break
        case "resumed": text = "Resumed"; break
        case "stopped": text = "Stopped"; break
        case "waits":
          text = e.cause === "room" ? "Waiting for a server"
            : e.cause === "quest" ? "Waiting for another quest"
            : e.cause === "owner" ? "Waiting for you"
            : e.cause === "limit" ? "Waiting for a model limit"
            : e.cause === "git" ? "Waiting for Git"
            : "Waiting"
          break
        case "on": text = "Wait is over"; break
        default: text = "Quest updated"; break
      }
      if (!why) why = undefined
      return { key: `ev-${i}-${e.at}`, at: e.at, order: i, kind: e.what, text, why, whyPlain, server: e.server }
    })
    return { items, legacy: false, undatedFound: [] }
  }

  // Earlier quests have no q.events: reconstruct only what is known from stored timestamps.
  const items: TimelineItem[] = []
  let seq = 0
  const push = (at: number | undefined, rank: number, kind: Happened["what"], text: string, extra?: { why?: string; server?: string }) => {
    if (!at) return
    items.push({ key: `leg-${seq++}-${at}`, at, order: rank, kind, text, ...extra })
  }

  push(q.at, 1, "posted", "Quest posted")
  if (q.leader?.started) {
    push(q.leader.started, 2, "taken", hero ? `${hero.name} started planning` : "Leader started", { server: q.leader.server })
  }
  if (q.leader?.ended) {
    push(q.leader.ended, 3, "planned", hero ? `${hero.name} finished planning` : "Leader finished", { server: q.leader.server })
  }
  for (const t of tasks) {
    if (t.run?.started) {
      push(t.run.started, 4, "begun", `${taskLabel(t.n)} began`, { server: t.run.server })
    }
    if (t.run?.ended) {
      if (t.state === "done") push(t.run.ended, 5, "done", `${taskLabel(t.n)} is done`, { server: t.run.server })
      else if (t.state === "stuck") push(t.run.ended, 5, "stuck", `${taskLabel(t.n)} got stuck`, { why: t.why, server: t.run.server })
      else push(t.run.ended, 5, "again", `${taskLabel(t.n)} ended`, { why: t.why, server: t.run.server })
    }
  }
  if (q.judge?.started) {
    push(q.judge.started, 6, "judge", q.round > 0 ? `Trial by the Judge began, round ${q.round}` : "Trial by the Judge began", { server: q.judge.server })
  }
  if (q.judge?.ended) {
    const passed = !!q.evidence?.length || q.state === "push?" || q.state === "pushing" || q.state === "going" || q.state === "delivered"
    push(q.judge.ended, 7, passed ? "passed" : "judge",
      passed
        ? (q.round > 0 ? `The Judge passed it, round ${q.round}` : "The Judge passed it")
        : (q.round > 0 ? `Judge round ${q.round} ended` : "Judge ended"),
      { server: q.judge.server })
  }
  if (q.ended) {
    const endKind: Happened["what"] = q.state === "delivered" ? "delivered" : q.state === "stopped" ? "stopped" : "stuck"
    const endText = q.state === "delivered" ? "Delivered" : q.state === "stopped" ? "Stopped" : words[q.state]
    push(q.ended, 8, endKind, endText)
  }

  items.sort((a, b) => a.at - b.at || a.order - b.order)
  return { items, legacy: true, undatedFound: q.found?.filter(Boolean) ?? [] }
}

export function QuestPage({ project, room, questId, backTo, backLabel, backShort }: {
  project?: Project
  room?: Room
  questId: string
  backTo: string
  backLabel: string
  backShort: string
}) {
  const live = useLive()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const q = live.quest.find(x => x.id === questId && (room ? x.room === room.id : x.project === project?.id))
  const locked = useProjectArchived(q?.project)
  const tasks = useTasks(questId)
  const hero = useLeader(q?.hero)
  const scopeName = room ? room.name : project?.name ?? ""

  useEffect(() => {
    headingRef.current?.focus()
  }, [questId, !!q])

  const timeline = useMemo(
    () => q ? buildTimeline(q, tasks, live.leader, live.user, hero) : { items: [], legacy: false, undatedFound: [] },
    [q, tasks, live.leader, live.user, hero],
  )

  if (!q) {
    return <main className="questpage" data-missing="">
      <header className="bar-top">
        <button type="button" className="quiet qp-back" aria-label={backLabel} onClick={() => go(backTo)}>
          <Icon name="back" size={16} /><span>{backShort}</span>
        </button>
        {scopeName && <span className="qp-crumb">{scopeName}</span>}
      </header>
      <div className="qp-scroll">
        <div className="nothing qp-missing">
          <img src={mark} alt="" width={56} height={56} />
          <h1 ref={headingRef} tabIndex={-1}>This quest is gone</h1>
          <p>It is not here any more. It may have been removed or belongs to another workspace.</p>
          <button type="button" className="go" onClick={() => go(backTo)}>{backLabel}</button>
        </div>
      </div>
    </main>
  }

  const tell = (what: string, text?: string) => order("quest", { id: q.id, what, text })
  const showCta = !locked && needs(q)
  const delivered = q.state === "delivered"
  const doneCount = delivered ? tasks.length : tasks.filter(t => t.state === "done").length
  const hasGoalBlock = !!(q.goal || q.words?.length || q.media?.length)
  const hasPlanBlock = !!(q.plan && (q.plan.summary || q.plan.tests?.length || q.plan.assumed?.length || q.plan.risks?.length || q.plan.hard !== undefined))
  const hasEvidenceBlock = !!(q.evidence?.length || q.shots?.length || q.commit || q.leader || q.judge)
  const hasLearnedBlock = !!(q.learned && (q.learned.memory.length > 0 || q.learned.skills.length > 0))
  const hasTimeline = timeline.items.length > 0 || timeline.undatedFound.length > 0
  const hasMainSections = hasGoalBlock || hasPlanBlock || tasks.length > 0 || hasEvidenceBlock || hasLearnedBlock

  return <main
    className="questpage"
    data-quest={q.id}
    data-state={q.state}
    data-needs={showCta || undefined}
  >
    <header className="bar-top">
      <button type="button" className="quiet qp-back" aria-label={backLabel} onClick={() => go(backTo)}>
        <Icon name="back" size={16} /><span>{backShort}</span>
      </button>
      <span className="qp-crumb">
        {scopeName}{scopeName && q.n !== undefined ? " · " : ""}{q.n !== undefined ? `Quest ${q.n}` : "Quest"}
      </span>
    </header>

    <div className="qp-scroll">
      <div className="qp-body">
        {locked && <div className="archived-bar" role="status">
          <p>This workspace is archived. Nothing runs.</p>
          <button className="go" onClick={() => order("project", { id: q.project, archived: false })}>Bring it back</button>
        </div>}
        {/* 1. The state, large, with what the person can do */}
        <section className="qp-hero" aria-label="Quest state">
          <StateBand q={q} owner locked={locked} tell={tell} large />
          <div className="qp-hero-inner">
            <div className="qp-head">
              <span className="face"><Face leader={hero} size={50} /></span>
              <div className="qp-id">
                <h1 ref={headingRef} tabIndex={-1}>{q.title}</h1>
                <small className="quest-sub">
                  {q.n !== undefined && <span>Quest {q.n}</span>}
                  {hero
                    ? <span>{hero.name}, Lv {hero.level}</span>
                    : q.state === "posted" ? <span>Waits for a Leader</span> : null}
                  {q.commit && q.state === "delivered" && <code>{q.commit.slice(0, 7)}</code>}
                </small>
              </div>
            </div>
            {delivered && q.built && <div className="qp-built"><span className="qp-kicker">What was built</span><Markdown text={q.built} /></div>}
            {delivered && q.planFile && <div className="qp-plan-link-row"><a className="button quiet qp-plan-link" href={folderHref(q.planFile)}><Icon name="folder" size={15} />Plan in the folder</a></div>}
            {q.why && <div className="why qp-why"><Markdown text={q.why} /></div>}
            {!locked && <Wants q={q} />}
            {!locked && <Orders q={q} full tell={tell} />}
            <LeftOver q={q} />
          </div>
        </section>

        {/* 2. The way, large, with the chosen task under it */}
        <Way tasks={tasks} state={q.state} large />

        {/* 3. The party now, and the marks of the Judge with the reasons */}
        <Party q={q} tasks={tasks} hero={hero} large />
        <JudgeRounds q={q} large showReasons />

        {/* 4–8 (Main) & 9 (Time line, beside the rest on wide windows) */}
        {(hasMainSections || hasTimeline) && <div className="qp-columns" data-split={(hasMainSections && hasTimeline) || undefined}>
          {hasMainSections && <div className="qp-main">
            {/* 4. The goal, and the owner's own words as quotes, with files sent along */}
            {hasGoalBlock && <section className="qp-section">
              <h2>Goal</h2>
              {q.goal && <div className="qp-goal" data-goal-text=""><Markdown text={q.goal} /></div>}
              {!!q.words?.length && <div className="qp-sub">
                <h3>Your words</h3>
                <div className="qp-words">
                  {q.words.map((w, i) => <blockquote key={i}>{w}</blockquote>)}
                </div>
              </div>}
              {!!q.media?.length && <div className="qp-sub">
                <h3>Files</h3>
                <ul className="qp-media">
                  {q.media.map(id => <li key={id}><Attachment id={id} media={live.media.find(x => x.id === id)} /></li>)}
                </ul>
              </div>}
            </section>}

            {/* 5. The plan: summary, tests, taken for granted, risks, how hard */}
            {hasPlanBlock && q.plan && <section className="qp-section">
              <div className="qp-section-head">
                <h2>Plan</h2>
                {q.plan.hard !== undefined && <Hardness value={q.plan.hard} />}
              </div>
              {q.plan.summary && <Markdown text={q.plan.summary} />}
              {!!q.plan.tests?.length && <div className="qp-sub">
                <h3>Tests</h3>
                <ul className="qp-list">{q.plan.tests.map((x, i) => <li key={i}><Markdown text={x} /></li>)}</ul>
              </div>}
              {!!q.plan.assumed?.length && <div className="qp-sub">
                <h3>Taken for granted</h3>
                <ul className="qp-list">{q.plan.assumed.map((x, i) => <li key={i}><Markdown text={x} /></li>)}</ul>
              </div>}
              {!!q.plan.risks?.length && <div className="qp-sub">
                <h3>Risks</h3>
                <ul className="qp-list">{q.plan.risks.map((x, i) => <li key={i}><Markdown text={x} /></li>)}</ul>
              </div>}
            </section>}

            {/* 6. The tasks as a list */}
            {tasks.length > 0 && <section className="qp-section">
              <div className="qp-section-head">
                <h2>Tasks</h2>
                <small>{doneCount} of {tasks.length} done</small>
              </div>
              <ol className="qp-tasks">
                {tasks.map(t => {
                  const st = delivered ? "done" : t.state
                  const role: Role = t.role ?? "builder"
                  const model = taskModel(t)
                  return <li key={t.id} className="qp-task" data-task={st}>
                    <div className="qp-task-head">
                      <h3><span className="qp-task-n">{t.n}.</span> {t.title}</h3>
                      <span className="way-pill" data-task={st}>{taskStateWord(t, delivered)}</span>
                    </div>
                    <dl className="qp-task-meta">
                      <div>
                        <dt>Role</dt>
                        <dd><span className="qp-role"><RoleIcon role={role} size={13} />{roleNames[role]}</span></dd>
                      </div>
                      {t.run?.server && <div><dt>Server</dt><dd>{t.run.server}</dd></div>}
                      {t.run && <div><dt>Time</dt><dd><Since run={t.run} /></dd></div>}
                      {t.tries > 0 && <div><dt>Tries</dt><dd>{t.tries}</dd></div>}
                      {t.after.length > 0 && <div><dt>After</dt><dd>{t.after.map(n => `#${n}`).join(", ")}</dd></div>}
                      {model && <div><dt>Model</dt><dd><code title={model}>{formatModel(model)}</code></dd></div>}
                      {t.run && <div className="qp-task-thread"><Thread run={t.run} /></div>}
                    </dl>
                    {t.done_means && <div className="qp-task-block">
                      <span className="qp-kicker">Done means</span>
                      <Markdown text={t.done_means} />
                    </div>}
                    <TaskCheck t={t} />
                    {t.why && <div className="qp-task-block why">
                      <span className="qp-kicker">Reason</span>
                      <Markdown text={t.why} />
                    </div>}
                    {t.summary && <div className="qp-task-block qp-task-result">
                      <span className="qp-kicker">Result</span>
                      <Markdown text={t.summary} />
                    </div>}
                    {t.brief && <details className="qp-brief">
                      <summary><Icon name="down" size={14} />Brief</summary>
                      <div className="qp-brief-body"><Markdown text={t.brief} /></div>
                    </details>}
                  </li>
                })}
              </ol>
            </section>}

            {/* 7. Evidence of the Judge, pictures, the commit, the threads of the Leader and the Judge */}
            {hasEvidenceBlock && <section className="qp-section">
              <h2>{q.evidence?.length || q.shots?.length || q.commit ? "Evidence & threads" : "Threads"}</h2>
              {!!q.evidence?.length && <div className="qp-sub">
                <h3>What the Judge saw</h3>
                <ul className="qp-list">{q.evidence.map((ev, i) => <li key={i}><Markdown text={ev} /></li>)}</ul>
              </div>}
              {!!q.shots?.length && <div className="qp-sub"><Shots shots={q.shots} /></div>}
              {q.commit && <div className="qp-commit">
                <span className="qp-kicker">Commit</span>
                <code>{q.commit}</code>
              </div>}
              {(q.leader || q.judge) && <div className="qp-sub">
                <h3>Threads</h3>
                <ul className="qp-threads">
                  {q.leader && <li>
                    <b>{hero ? `Leader (${hero.name})` : "Leader"}</b>
                    <span>on {q.leader.server}</span>
                    <span><Since run={q.leader} /></span>
                    {q.leader.model && <code title={q.leader.model}>{formatModel(q.leader.model)}</code>}
                    <Thread run={q.leader} />
                  </li>}
                  {q.judge && <li>
                    <b>{isShortCheck(q) ? "Helper, short check" : `Judge${q.round > 0 ? `, round ${q.round}` : ""}`}</b>
                    <span>on {q.judge.server}</span>
                    <span><Since run={q.judge} /></span>
                    {q.judge.model && <code title={q.judge.model}>{formatModel(q.judge.model)}</code>}
                    <Thread run={q.judge} />
                  </li>}
                </ul>
              </div>}
            </section>}

            {/* 8. What was learned: q.learned.memory and q.learned.skills */}
            {hasLearnedBlock && q.learned && <section className="qp-section">
              <h2>What was learned</h2>
              {q.learned.memory.length > 0 && <div className="qp-sub">
                <h3>Memory</h3>
                <ul className="qp-list">{q.learned.memory.map((m, i) => <li key={i}><Markdown text={m} /></li>)}</ul>
              </div>}
              {q.learned.skills.length > 0 && <div className="qp-sub">
                <h3>Skills</h3>
                <ul className="qp-skills">
                  {q.learned.skills.map((s, i) => <li key={i}>
                    <b>{s.name}</b>
                    <Markdown text={s.text} />
                  </li>)}
                </ul>
              </div>}
            </section>}
          </div>}

          {/* 9. The time line, what happened when */}
          {hasTimeline && <section className="qp-section qp-timeline-col" aria-label="Time line">
            <div className="qp-section-head">
              <h2>Time line</h2>
              {timeline.legacy && <small>From saved runs</small>}
            </div>
            {timeline.items.length > 0 && <ol className="timeline">
              {timeline.items.map((item, i) => {
                const prev = timeline.items[i - 1]
                const newDay = !prev || new Date(prev.at).toDateString() !== new Date(item.at).toDateString()
                const delta = prev ? item.at - prev.at : 0
                return <li key={item.key} className="timeline-item" data-kind={item.kind}>
                  {newDay && <p className="timeline-day"><span>{day(item.at)}</span></p>}
                  <div className="timeline-row">
                    <i className="timeline-dot" aria-hidden="true" />
                    <div className="timeline-body">
                      <p className="timeline-time">
                        <time dateTime={new Date(item.at).toISOString()}>{clock(item.at)}</time>
                        {delta >= 1000 && <span className="timeline-gap">+{span(delta)}</span>}
                        {item.server && <span className="timeline-srv">on {item.server}</span>}
                      </p>
                      <p className="timeline-what">{item.why ? `${item.text}:` : item.text}</p>
                      {item.why && (item.whyPlain
                        ? <p className="timeline-note">{item.why}</p>
                        : <div className="timeline-why"><Markdown text={item.why} /></div>)}
                    </div>
                  </div>
                </li>
              })}
            </ol>}
            {timeline.legacy && timeline.undatedFound.length > 0 && <div className="qp-sub">
              <h3>Earlier Judge rounds</h3>
              <ul className="qp-list">{timeline.undatedFound.map((f, i) => <li key={i}><Markdown text={f} /></li>)}</ul>
            </div>}
          </section>}
        </div>}
      </div>
    </div>
  </main>
}
