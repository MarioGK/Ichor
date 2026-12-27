/** Desktop Atlas home. A selection replaces this panel, so drafts must survive unmounts. */
import { useRef, useState } from "react"
import { isOwner } from "../../rights.ts"
import { isDue, openTodos } from "../../todowords.ts"
import type { Project, Quest, Todo, User } from "../../types.ts"
import { Button, Empty, Field, Meter, Plate, SigilFrame, useSlowClock } from "../game/kit.tsx"
import { Icon } from "../icons.tsx"
import { useKeptText } from "../kept-text.ts"
import { change, useLiveSlice } from "../live.ts"
import { formatTodoDueWhyUi, formatTodoWhenUi, MAX_OPEN_TODOS, MAX_TODO_TEXT } from "../todo-display.ts"
import { go } from "../ui.tsx"
import { etaSeenRef } from "../eta-seen.ts"
import { shortEtaSeen, type AtlasModel, type AtlasQuestPlace } from "./model.ts"
import type { NeedEntry } from "./needs.tsx"
import css from "./map-priorities.css" with { type: "text" }

type PrioritiesProps = {
  project: Project
  model: AtlasModel
  needs: readonly NeedEntry[]
  onSelectQuest: (id: string) => void
}

type TodoProps = {
  project: Project
  todos: readonly Todo[]
  quests: readonly Quest[]
  connected: boolean
  me?: User
}

function PriorityTodos({ project, todos, quests, connected, me }: TodoProps & { me: User }) {
  const [draft, setDraft] = useKeptText(`atlas todo ${me.id} ${project.id}`)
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
    setError("")
    setSaving(item?.id ?? "add")
    const result = await change("todo", item ? { id: item.id, state: "done" } : { project: project.id, text })
    setSaving("")
    if (!result.ok) return setError(result.why)
    if (!item) {
      setDraft("", draft)
      field.current?.focus()
    }
  }

  return <section className="atlas-priority-todos" aria-label="God’s to-do list">
    <header>
      <h2><Icon name="queue" />To-do <small>{items.length}</small></h2>
      <Button size="sm" aria-label="Open all to-dos" feelKind="open" onClick={() => go(`w/${project.id}/todo`)}>
        All <Icon name="next" size={14} />
      </Button>
    </header>
    {project.archived ? <p role="status">Archived · Read only</p> : full ?
      <p role="status">List full. Finish a to-do to add another.</p> :
      <form onSubmit={e => { e.preventDefault(); void save() }}>
        <Field label="New to-do">
          <input ref={field} aria-label="New to-do" placeholder="Add a to-do…" maxLength={MAX_TODO_TEXT}
            readOnly={saving === "add"} value={draft} onChange={e => setDraft(e.target.value)} />
        </Field>
        <Button kind="main" type="submit" aria-label="Add to-do" disabled={locked || !text} loading={saving === "add"}>
          <Icon name="plus" />
        </Button>
      </form>}
    {error ? <p role="alert">{error}</p> : !connected && <p role="status">Offline · Changes need a connection.</p>}
    {items.length === 0 ? <Empty title="No open to-dos" icon={<Icon name="check" />} /> :
      <ul>
        {items.map(item => {
          const when = isDue(item) ? formatTodoDueWhyUi(item.due, quests) : formatTodoWhenUi(item.when, quests, now)?.label
          return <li key={item.id} data-todo={item.id} data-due={isDue(item) || undefined}>
            {!project.archived && <Button className="atlas-priority-check" aria-label={`Complete ${item.text}`} title="Mark done"
              feelKind="tick" disabled={locked} loading={saving === item.id} onClick={() => void save(item)}>
              <span><Icon name="check" size={14} /></span>
            </Button>}
            <span>{item.text}{when && <small>{when}</small>}</span>
          </li>
        })}
      </ul>}
  </section>
}

/** Match the request strip for decisions, then use the Atlas order for blocked, running and queued work. */
function importantQuests(model: AtlasModel, needs: readonly NeedEntry[]) {
  const quests = new Map<string, AtlasQuestPlace>()
  for (const entry of needs) {
    const q = model.byId[entry.id]
    if (q?.kind !== "quest" || (q.state === "stuck" && entry.kind !== "question")) continue
    quests.set(q.id, q)
    if (quests.size === 3) break
  }
  for (const entry of model.list) {
    if (entry.group === "finished" || quests.size === 3) break
    const q = model.byId[entry.id]
    if (q?.kind === "quest") quests.set(q.id, q)
  }
  return [...quests.values()]
}

export function MapPrioritiesView({ project, model, needs, onSelectQuest, me, ...live }: PrioritiesProps & TodoProps) {
  const quests = importantQuests(model, needs)
  return <Plate as="aside" className="atlas-priorities" flush aria-label="Workspace priorities">
    <style>{css}</style>
    {me && isOwner(me) && <PriorityTodos key={`${me.id}:${project.id}`} project={project} me={me} {...live} />}
    <section className="atlas-priority-quests" aria-label="Important quests">
      <header>
        <h2><Icon name="quests" />Important quests</h2>
        <Button size="sm" aria-label="Open all quests" feelKind="open" onClick={() => go(`w/${project.id}/board`)}>
          All <Icon name="next" size={14} />
        </Button>
      </header>
      {quests.length === 0 && <Empty title="No open quests" text={project.archived ? undefined : "Ask God on the map to start one."} />}
      {quests.map(q => {
        const { glance, id, n, title } = q
        const status = needs.some(need => need.id === id && need.kind === "question") ? "Question"
          : project.archived || q.needs ? glance.state : q.sub
        const percent = Math.round(glance.progress * 100)
        const seen = isOwner(me) && status === q.sub ? shortEtaSeen(q.eta, id) : undefined
        const shown = seen && status.endsWith(seen.text) ? seen : undefined
        const statusText = shown
          ? <>{status.slice(0, status.length - shown.text.length)}<span ref={etaSeenRef(shown.quest, shown.form, shown.text)}>{shown.text}</span></>
          : status
        return <Button key={id} full data-panel-row={id} data-priority-id={id} data-place={id} data-tone={glance.tone}
          title={title} feelKind="open" onClick={() => onSelectQuest(id)}
          icon={<SigilFrame kind="quest" size={36} quest={glance} tone={glance.tone} />}>
          <span className="atlas-priority-title">{title}</span>
          <span className="atlas-priority-meta"><b>#{n}</b><span>{statusText}</span><strong>{percent}%</strong></span>
          <Meter size="sm" value={glance.progress} tone={glance.tone} />
        </Button>
      })}
    </section>
  </Plate>
}

export function MapPriorities(props: PrioritiesProps) {
  const live = useLiveSlice(s => ({ me: s.me, todos: s.todo, quests: s.quest, connected: s.state === "open" }))
  return <MapPrioritiesView {...props} {...live} />
}
