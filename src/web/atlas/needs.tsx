/** What needs the owner at the top of the Blood Atlas, using kit.tsx (Button, Glyph, Tag). Gold lives ONLY here and on waiting places. */
import { memo, useMemo, useState } from "react"
import { noticeOf } from "../../notice.ts"
import { say, type Status, type StatusAction } from "../../status.ts"
import type { Project, Quest, Task } from "../../types.ts"
import { Button, Glyph } from "../game/kit.tsx"
import { order, useAllTasks, useLive } from "../live.ts"
import { angelCopy } from "./model.ts"

export type NeedEntry = {
  id: string
  n: number
  title: string
  you: string
  act?: StatusAction
  status: Status
}

/** Same rule and order as 'Needs you' in src/web/game/board.tsx for the owner of `project`. */
export function needsEntries(project: Project, quests: Quest[], tasks: Task[], now?: number): NeedEntry[] {
  const projectQuests = quests.filter(q => q.project === project.id)
  const tasksByQuest = new Map<string, Task[]>()
  for (const t of tasks) {
    let arr = tasksByQuest.get(t.quest)
    if (!arr) tasksByQuest.set(t.quest, arr = [])
    arr.push(t)
  }
  const titles = new Map<number, string>()
  for (const q of projectQuests) {
    if (q.n !== undefined) titles.set(q.n, q.title)
  }
  const titleOf = (n: number) => titles.get(n)

  const out: NeedEntry[] = []
  for (const q of projectQuests) {
    const raw = say(q, tasksByQuest.get(q.id) ?? [], {
      guest: false,
      ask: project.push === "ask",
      live: !!project.live,
      archived: !!project.archived,
      title: titleOf,
      now,
    })
    if (!raw.needs) continue
    const status: Status = {
      ...raw,
      now: angelCopy(raw.now),
      next: angelCopy(raw.next),
      you: q.state === "push?" ? noticeOf(q).line : angelCopy(raw.you),
    }
    out.push({ id: q.id, n: q.n ?? 0, title: q.title, you: status.you, act: status.act, status })
  }
  out.sort((a, b) => b.n - a.n)
  return out
}

export type NeedsStripViewProps = {
  entries: NeedEntry[]
  onOpen: (questId: string) => void
  onAct: (questId: string, act: StatusAction) => void
  onMore?: () => void
  moreOpen?: boolean
  initialExpanded?: boolean
}

function NeedRow({
  entry,
  onOpen,
  onAct,
}: {
  entry: NeedEntry
  onOpen: (questId: string) => void
  onAct: (questId: string, act: StatusAction) => void
}) {
  return <article className="atlas-need" data-place={entry.id} data-needs="">
    <button type="button" className="atlas-need-open" onClick={() => onOpen(entry.id)}>
      <span className="atlas-need-title">{entry.title}</span>
      <span className="atlas-need-you">{entry.you}</span>
    </button>
    {entry.act && (
      <Button
        kind="you"
        size="sm"
        className="atlas-need-act"
        onClick={() => onAct(entry.id, entry.act!)}
      >
        {angelCopy(entry.act.label)}
      </Button>
    )}
  </article>
}

export const NeedsStripView = memo(function NeedsStripView({
  entries,
  onOpen,
  onAct,
  onMore,
  moreOpen,
  initialExpanded = false,
}: NeedsStripViewProps) {
  const [expanded, setExpanded] = useState(initialExpanded)
  if (!entries.length) return null

  const extra = entries.length - 1
  const isExpanded = onMore ? false : expanded
  const shown = isExpanded ? entries : [entries[0]!]

  return <section className="atlas-needs" data-expanded={isExpanded || undefined} aria-label="Needs you">
    <div className="atlas-needs-bar">
      <span className="atlas-needs-lead" aria-hidden="true">
        <Glyph name="you" size={13} />
        <b className="atlas-needs-count">{entries.length}</b>
        <span>Needs you</span>
      </span>
      <div className="atlas-needs-list">
        {shown.map(entry => <NeedRow key={entry.id} entry={entry} onOpen={onOpen} onAct={onAct} />)}
      </div>
      {extra > 0 && (
        <Button
          kind="quiet"
          size="sm"
          className="atlas-needs-more"
          aria-expanded={onMore ? !!moreOpen : expanded}
          onClick={() => (onMore ? onMore() : setExpanded(v => !v))}
        >
          {isExpanded ? "Less" : `+${extra} more`}
        </Button>
      )}
    </div>
  </section>
})

export function NeedsStrip({
  project,
  entries: entriesProp,
  onOpen,
  onMore,
  moreOpen,
}: {
  project: Project
  entries?: NeedEntry[]
  onOpen: (questId: string) => void
  onMore?: () => void
  moreOpen?: boolean
}) {
  const live = useLive()
  const tasks = useAllTasks()
  const computed = useMemo(
    () => (entriesProp ? entriesProp : needsEntries(project, live.quest, tasks)),
    [entriesProp, project, live.quest, tasks],
  )
  const onAct = (id: string, act: StatusAction) => {
    order("quest", { id, what: act.what, ...(act.text !== undefined ? { text: act.text } : {}) })
  }
  return <NeedsStripView entries={computed} onOpen={onOpen} onAct={onAct} onMore={onMore} moreOpen={moreOpen} />
}
