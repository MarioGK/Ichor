/**
 * Private workspace priorities and decision-first quest summary for the Quest Board.
 * Replaces atlas/map-priorities.tsx with zero map or city dependencies.
 * Drafts live in useKeptText so they survive delayed saves, tab switches, and quest detours.
 */
import { useRef, useState } from "react"
import { isOwner } from "../../../rights.ts"
import { eta, say, shownQuestions, usual, type QuestEta } from "../../../status.ts"
import { isDue, openTodos } from "../../../todowords.ts"
import type { Leader, Project, Quest, Server, Task, Todo, User } from "../../../types.ts"
import { etaSeenRef } from "../../eta-seen.ts"
import { Icon } from "../../icons.tsx"
import { useKeptText } from "../../kept-text.ts"
import { change, useAllTasks, useLiveSlice } from "../../live.ts"
import { formatTodoDueWhyUi, formatTodoWhenUi, MAX_OPEN_TODOS, MAX_TODO_TEXT } from "../../todo-display.ts"
import { go } from "../../ui.tsx"
import { etaModel, questGlance } from "../glance.ts"
import { Button, Empty, Field, Meter, Plate, SigilFrame, useSlowClock } from "../kit.tsx"
import type { QuestGlance } from "../types.ts"
import { angelWords } from "./art.tsx"
import css from "./priorities.css" with { type: "text" }

export type PriorityQuestEntry = {
  id: string
  n: number
  title: string
  statusText: string
  isQuestion: boolean
  needs: boolean
  glance: QuestGlance
  eta?: QuestEta
}

function shortEtaSeenInfo(est: QuestEta | undefined, questId: string) {
  if (!est?.known || !est.short) return undefined
  const p = est.shortPresentation
  if (!p || (p.middleMin === undefined && p.upperMin === undefined) || p.quest !== questId) return undefined
  return { quest: p.quest, form: "short" as const, text: est.short }
}

function priorityGroupRank(q: Quest, hasQuestion: boolean, needsDecision: boolean): number {
  if (hasQuestion) return 0
  if (needsDecision) {
    if (q.wants) return 1
    if (q.state === "asking") return 2
    if (q.state === "push?") return 3
    if (q.state === "stuck") return 4
    return 5
  }
  if (q.state === "stuck") return 6
  if (q.state === "judging") return 7
  if (q.state === "planning" || q.state === "working" || q.state === "pushing" || q.state === "going") {
    return !q.anyway && q.behind?.length ? 9 : 8
  }
  if (q.state === "paused") return 9
  return 10
}

/**
 * Selects up to `limit` open quests for `project` in decision-first order:
 * open questions, needs-you decisions (model pick, plan ready, ready for live),
 * stuck, running, waiting, then planned. Excludes delivered, stopped, and other workspaces.
 */
export function importantQuests(
  project: Project,
  quests: readonly Quest[],
  tasks: readonly Task[] = [],
  now?: number,
  opts?: {
    leaders?: readonly Leader[]
    servers?: readonly Server[]
    limit?: number
  },
): PriorityQuestEntry[] {
  const limit = opts?.limit ?? 3
  const projectQuests = quests.filter(q => q.project === project.id && q.state !== "delivered" && q.state !== "stopped")
  if (!projectQuests.length || limit <= 0) return []

  const tasksByQuest = new Map<string, Task[]>()
  for (const t of tasks) {
    const arr = tasksByQuest.get(t.quest)
    if (arr) arr.push(t)
    else tasksByQuest.set(t.quest, [t])
  }

  const titleByN = new Map<number, string>()
  for (const q of projectQuests) {
    if (q.n !== undefined) titleByN.set(q.n, q.title)
  }

  const projectUsual = usual(projectQuests, [...tasks], project.id, { live: !!project.live })
  const projectEtaModel = etaModel(projectQuests, [...tasks], project.id, tasksByQuest, { now })

  const ranked = projectQuests.map(q => {
    const qTasks = tasksByQuest.get(q.id) ?? []
    const hasQuestion = !project.archived && (
      shownQuestions(q, now).length > 0
      || (q.state === "stuck" && q.help?.state === "asked")
    )
    const needsDecision = !project.archived && (
      hasQuestion
      || q.state === "asking"
      || q.state === "push?"
      || !!q.wants
    )
    const status = say(q, qTasks, {
      ask: project.push === "ask",
      live: !!project.live,
      archived: !!project.archived,
      guest: false,
      title: n => titleByN.get(n),
      now,
    })
    const glance = questGlance(q, {
      tasks: qTasks,
      project,
      quests: projectQuests,
      leaders: opts?.leaders ? [...opts.leaders] : undefined,
      servers: opts?.servers ? [...opts.servers] : undefined,
      etaModel: projectEtaModel,
      now,
      guest: false,
    })
    const questEta = eta(q, qTasks, projectUsual, {
      now,
      live: !!project.live,
      archived: !!project.archived,
      guest: false,
    })
    const baseState = hasQuestion ? "Question" : angelWords(glance.state)
    const statusText = !project.archived && !needsDecision && questEta?.short
      ? `${baseState} · ${questEta.short}`
      : baseState
    return {
      rank: priorityGroupRank(q, hasQuestion, needsDecision),
      n: q.n,
      entry: {
        id: q.id,
        n: q.n,
        title: q.title,
        statusText: angelWords(statusText || status.now),
        isQuestion: hasQuestion,
        needs: needsDecision || q.state === "stuck",
        glance,
        ...(questEta ? { eta: questEta } : {}),
      } satisfies PriorityQuestEntry,
    }
  })

  ranked.sort((a, b) => a.rank - b.rank || b.n - a.n || a.entry.id.localeCompare(b.entry.id))
  return ranked.slice(0, limit).map(r => r.entry)
}

export type WorkspacePrioritiesProps = {
  project: Project
  onSelectQuest: (id: string) => void
  limit?: number
  collapsible?: boolean
  defaultOpen?: boolean
}

type PriorityTodoProps = {
  project: Project
  todos: readonly Todo[]
  quests: readonly Quest[]
  connected: boolean
  me: User
}

function PriorityTodos({ project, todos, quests, connected, me }: PriorityTodoProps) {
  const [draft, setDraft] = useKeptText(`board todo ${me.id} ${project.id}`)
  const [saving, setSaving] = useState("")
  const [error, setError] = useState("")
  const field = useRef<HTMLInputElement>(null)
  const now = useSlowClock()
  const items = openTodos(todos.filter(t => t.project === project.id))
    .sort((a, b) => Number(isDue(b)) - Number(isDue(a)))
  const full = items.length >= MAX_OPEN_TODOS
  const text = draft.replace(/\s+/g, " ").trim()
  const locked = !connected || !!saving

  async function save(item?: Todo) {
    if (locked || project.archived || (!item && (!text || full))) return
    const submitted = draft
    setError("")
    setSaving(item?.id ?? "add")
    const result = await change("todo", item ? { id: item.id, state: "done" } : { project: project.id, text })
    setSaving("")
    if (!result.ok) return setError(result.why)
    if (!item) {
      // Only clear the draft that was actually submitted; keep newer text typed during save.
      setDraft("", submitted)
      field.current?.focus()
    }
  }

  return (
    <section className="gb-priority-todos" aria-label="Private workspace to-dos">
      <header>
        <h2><Icon name="queue" />To-do <small>{items.length}</small></h2>
        <Button size="sm" aria-label="Open all to-dos" feelKind="open" onClick={() => go(`w/${project.id}/todo`)}>
          All <Icon name="next" size={14} />
        </Button>
      </header>
      <p className="gb-priority-scope">Private to this workspace · Separate from God follow-ups in chat</p>
      {project.archived ? (
        <p role="status">Archived · Read only</p>
      ) : full ? (
        <p role="status">List full. Finish a to-do to add another.</p>
      ) : (
        <form onSubmit={e => { e.preventDefault(); void save() }}>
          <Field label="New to-do">
            <input
              ref={field}
              aria-label="New to-do"
              placeholder="Add a to-do…"
              maxLength={MAX_TODO_TEXT}
              readOnly={saving === "add"}
              value={draft}
              onChange={e => setDraft(e.target.value)}
            />
          </Field>
          <Button kind="main" type="submit" aria-label="Add to-do" disabled={locked || !text} loading={saving === "add"}>
            <Icon name="plus" />
          </Button>
        </form>
      )}
      {error ? (
        <p role="alert">{error}</p>
      ) : !connected && (
        <p role="status">Offline · Changes need a connection.</p>
      )}
      {items.length === 0 ? (
        <Empty title="No open to-dos" icon={<Icon name="check" />} />
      ) : (
        <ul>
          {items.map(item => {
            const when = isDue(item) ? formatTodoDueWhyUi(item.due, quests) : formatTodoWhenUi(item.when, quests, now)?.label
            return (
              <li key={item.id} data-todo={item.id} data-due={isDue(item) || undefined}>
                {!project.archived && (
                  <Button
                    className="gb-priority-check"
                    aria-label={`Complete ${item.text}`}
                    title="Mark done"
                    feelKind="tick"
                    disabled={locked}
                    loading={saving === item.id}
                    onClick={() => void save(item)}
                  >
                    <span><Icon name="check" size={14} /></span>
                  </Button>
                )}
                <span>{item.text}{when && <small>{when}</small>}</span>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

export type WorkspacePrioritiesViewProps = WorkspacePrioritiesProps & {
  quests: readonly Quest[]
  tasks?: readonly Task[]
  todos?: readonly Todo[]
  leaders?: readonly Leader[]
  servers?: readonly Server[]
  connected: boolean
  me?: User
  now?: number
}

/** Pure view (props in, no live store) for SSR verification and board rendering. */
export function WorkspacePrioritiesView({
  project,
  quests,
  tasks = [],
  todos = [],
  leaders,
  servers,
  connected,
  me,
  now,
  limit = 3,
  collapsible = false,
  defaultOpen = false,
  onSelectQuest,
}: WorkspacePrioritiesViewProps) {
  const canSeePrivate = !!me && isOwner(me)
  const items = importantQuests(project, quests, tasks, now, { leaders, servers, limit })
  const openTodoCount = canSeePrivate ? openTodos(todos.filter(t => t.project === project.id)).length : 0

  const body = (
    <Plate as="aside" className="gb-priorities" flush aria-label="Workspace priorities">
      <style>{css}</style>
      {canSeePrivate && (
        <PriorityTodos
          key={`${me.id}:${project.id}`}
          project={project}
          todos={todos}
          quests={[...quests]}
          connected={connected}
          me={me}
        />
      )}
      <section className="gb-priority-quests" aria-label="Important quests">
        <header>
          <h2><Icon name="quests" />Important quests</h2>
          <Button size="sm" aria-label="Open all quests" feelKind="open" onClick={() => go(`w/${project.id}/board`)}>
            All <Icon name="next" size={14} />
          </Button>
        </header>
        {items.length === 0 ? (
          <Empty title="No open quests" text={project.archived ? undefined : "Ask God in chat to start one."} />
        ) : (
          <div className="gb-priority-quest-list">
            {items.map(q => {
              const percent = Math.round(q.glance.progress * 100)
              const seen = canSeePrivate ? shortEtaSeenInfo(q.eta, q.id) : undefined
              const shown = seen && q.statusText.endsWith(seen.text) ? seen : undefined
              const statusNode = shown
                ? <>{q.statusText.slice(0, q.statusText.length - shown.text.length)}<span ref={etaSeenRef(shown.quest, shown.form, shown.text)}>{shown.text}</span></>
                : q.statusText
              return (
                <Button
                  key={q.id}
                  full
                  className="gb-priority-quest-row"
                  data-priority-id={q.id}
                  data-tone={q.glance.tone}
                  title={q.title}
                  feelKind="open"
                  onClick={() => onSelectQuest(q.id)}
                  icon={<SigilFrame kind="quest" size={36} quest={q.glance} tone={q.glance.tone} />}
                >
                  <span className="gb-priority-title">{q.title}</span>
                  <span className="gb-priority-meta"><b>#{q.n}</b><span>{statusNode}</span><strong>{percent}%</strong></span>
                  <Meter size="sm" value={q.glance.progress} tone={q.glance.tone} />
                </Button>
              )
            })}
          </div>
        )}
      </section>
    </Plate>
  )

  if (!collapsible) return body

  const summaryBits = [
    canSeePrivate && openTodoCount > 0 ? `${openTodoCount} to-do` : "",
    items.length > 0 ? `${items.length} important` : "",
  ].filter(Boolean).join(" · ") || "Priorities"

  return (
    <details className="gb-priority-disclosure" open={defaultOpen || undefined}>
      <summary>
        <Icon name="queue" size={16} />
        <span>Priorities</span>
        <small>{summaryBits}</small>
        <Icon name="down" size={14} />
      </summary>
      {body}
    </details>
  )
}

export function WorkspacePriorities(props: WorkspacePrioritiesProps) {
  const live = useLiveSlice(s => ({
    me: s.me,
    todos: s.todo,
    quests: s.quest,
    leaders: s.leader,
    servers: s.server,
    connected: s.state === "open",
  }))
  const tasks = useAllTasks()
  return <WorkspacePrioritiesView {...props} {...live} tasks={tasks} />
}
