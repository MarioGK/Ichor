import { reviewed } from "../../quest-confirmation.ts"
/** What needs the owner at the top of the Blood Atlas, using kit.tsx (Button, Glyph, Tag). Gold lives ONLY here and on waiting places. */
import { memo, useMemo, useState } from "react"
import { noticeOf } from "../../notice.ts"
import { inInbox, type Need } from "../../needs.ts"
import { hasHelpAnswer } from "../game/help-answer.tsx"
import { shownQuestions, say, type Status, type StatusAction } from "../../status.ts"
import type { Message, Project, Quest, Settings, Task, User } from "../../types.ts"
import { counts, type ScopeCounts } from "../counts.ts"
import { Button, Glyph } from "../game/kit.tsx"
import { order, useAllTasks, useConnectionState, useLiveSlice } from "../live.ts"
import { go } from "../ui.tsx"
import { angelCopy } from "./model.ts"

export type NeedEntry = {
  id: string
  n: number
  title: string
  you: string
  act?: StatusAction
  status?: Status
  kind?: "quest" | "question" | "unread"
  href?: string
  messageQuestion?: { need: Need; note: Message }
}

export type NeedsEntriesExtra = {
  messages?: readonly Message[]
  users?: readonly User[]
  settings?: Settings
  scope?: ScopeCounts
}

function needHref(url: string): string {
  const hash = url.indexOf("#")
  return hash >= 0 ? url.slice(hash + 1) : url.replace(/^\/+/, "")
}

function stripGodPrefix(title: string, name: string): string {
  const prefix = `${name}: `
  return name && title.startsWith(prefix) ? title.slice(prefix.length) : title
}

/** Same rule and order as 'Needs you' in src/web/game/board.tsx for the owner of `project`. */
export function needsEntries(
  project: Project,
  quests: Quest[],
  tasks: Task[],
  now?: number,
  extra?: NeedsEntriesExtra,
): NeedEntry[] {
  const scope = extra?.scope ?? counts({
    projects: [project],
    quests,
    tasks,
    messages: extra?.messages,
    users: extra?.users,
    settings: extra?.settings,
    guest: false,
    now,
  }).forProject(project.id)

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
  for (const q of scope.youQuests) {
    const raw = say(q, tasksByQuest.get(q.id) ?? [], {
      guest: false,
      ask: project.push === "ask",
      live: !!project.live,
      archived: !!project.archived,
      title: titleOf,
      now,
    })
    const status: Status = {
      ...raw,
      now: angelCopy(raw.now),
      next: angelCopy(raw.next),
      you: q.state === "push?" ? noticeOf(q).line : angelCopy(raw.you),
    }
    const question = (!q.may || project.projectOwner) && !project.archived && (!q.may && hasHelpAnswer(q) ? q.help!.question : shownQuestions(q, now)[0]?.parts[0]?.text)
    out.push({ id: q.id, n: q.n ?? 0, title: q.title, you: question || status.you,
      act: question ? undefined : status.act, status, kind: question ? "question" : "quest" })
  }

  const notes = new Map(extra?.messages?.map(m => [m.id, m]))
  for (const n of scope.otherNeeds) {
    const note = inInbox(n) && n.message && !project.archived && notes.get(n.message)
    out.push({
      id: n.key,
      n: 0,
      title: stripGodPrefix(n.title, project.name),
      you: n.body || (n.kind === "question" ? "The God asked a question." : "Not answered yet."),
      kind: n.kind === "question" ? "question" : "unread",
      ...(note ? { messageQuestion: { note, need: n } } : { href: needHref(n.url) }),
    })
  }
  return out.sort((a, b) => Number(b.kind === "question") - Number(a.kind === "question") || b.n - a.n)
}

export type NeedsStripViewProps = {
  entries: NeedEntry[]
  onOpen: (questId: string) => void
  onAct: (questId: string, act: StatusAction) => void
  onOpenHref?: (href: string) => void
  onMore?: () => void
  moreOpen?: boolean
  initialExpanded?: boolean
}

export function NeedRow({
  entry,
  onOpen,
  onAct,
  onOpenHref,
}: {
  entry: NeedEntry
  onOpen: (questId: string) => void
  onAct: (questId: string, act: StatusAction) => void
  onOpenHref?: (href: string) => void
}) {
  const state = useConnectionState()
  const offline = state !== "open" && state !== "opening"
  const openHref = onOpenHref ?? go
  // A God question is already the title. A quest question lives in the action line.
  const ask = entry.kind === "question" ? (entry.status ? "quest" : "god") : undefined
  return <article className="atlas-need" data-place={entry.id} data-needs="" data-ask={ask}>
    <button
      type="button"
      className="atlas-need-open"
      onClick={() => (entry.href ? openHref(entry.href) : onOpen(entry.id))}
    >
      <span className="atlas-need-title">{entry.title}</span>
      <span className="atlas-need-you">{offline && entry.act?.what === "push" ? "Awaiting approval" : entry.you}</span>
    </button>
    {entry.kind === "question" && !entry.href ? (
      <Button kind="you" size="sm" className="atlas-need-act" onClick={() => onOpen(entry.id)}>Answer</Button>
    ) : entry.act && !offline ? (
      <Button
        kind="you"
        size="sm"
        className="atlas-need-act"
        onClick={() => onAct(entry.id, entry.act!)}
      >
        {angelCopy(entry.act.label)}
      </Button>
    ) : entry.href ? (
      <Button
        kind="you"
        size="sm"
        className="atlas-need-act"
        onClick={() => openHref(entry.href!)}
      >
        {entry.kind === "question" ? "Answer" : "Open"}
      </Button>
    ) : null}
  </article>
}

export const NeedsStripView = memo(function NeedsStripView({
  entries,
  onOpen,
  onAct,
  onOpenHref,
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
        {shown.map(entry => <NeedRow key={entry.id} entry={entry} onOpen={onOpen} onAct={onAct} onOpenHref={onOpenHref} />)}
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
  onOpenHref,
  onMore,
  moreOpen,
}: {
  project: Project
  entries?: NeedEntry[]
  onOpen: (questId: string) => void
  onOpenHref?: (href: string) => void
  onMore?: () => void
  moreOpen?: boolean
}) {
  const { me, quest, message, user, setting } = useLiveSlice(s => ({ me: s.me, quest: s.quest, message: s.message, user: s.user, setting: s.settings[0] }))
  const tasks = useAllTasks()
  const computed = useMemo(
    () => (entriesProp
      ? entriesProp
      : needsEntries(project, quest, tasks, undefined, {
          scope: counts({ projects: [project], quests: quest, tasks, messages: message, users: user, settings: setting,
            guest: me?.role === "guest", owner: me?.role !== "member", member: me?.id }).forProject(project.id),
          messages: message,
          users: user,
          settings: setting,
        })),
    [entriesProp, project, quest, message, user, setting, tasks, me],
  )
  const onAct = (id: string, act: StatusAction) => {
    order("quest", { id, what: act.what, ...reviewed(quest.find(q => q.id === id), project), ...(act.text !== undefined ? { text: act.text } : {}) })
  }
  return <NeedsStripView entries={computed} onOpen={onOpen} onAct={onAct} onOpenHref={onOpenHref} onMore={onMore} moreOpen={moreOpen} />
}
