/**
 * Compact status lines, message outcome signs, saved-file lines, to-do lines,
 * and live Working indicator for the God chat.
 */
import { memo, useState, type ReactNode } from "react"
import { awaitingLink } from "../../../pending-link.ts"
import { badge, line, say } from "../../../status.ts"
import type { Message as MessageDoc, Project, Quest, Run, SavedFile, Task, Todo } from "../../../types.ts"
import { citeAttr } from "../../cite.tsx"
import { useRole } from "../../live.ts"
import { useLimitNames } from "../../model-places.tsx"
import { godTurnHref } from "../../places.ts"
import { isBehind, shortModel } from "../../promises.tsx"
import { summarizeTodoLines, todoLineLabel, wakeTodoTitle } from "../../todo.tsx"
import { clock, Icon, isShortCheck, needs, questPath, StateIcon } from "../../ui.tsx"
import { formatSince, Glyph, Tip, useClock, type Tone } from "../kit.tsx"
import { FailedNoteRetry } from "../note-retry.tsx"
import { deliveryLabel } from "../delivery.ts"
import {
  asAngel,
  deliveryLinesOf,
  firstSentenceOf,
  firstStoredLine,
  safeInternalAgentHref,
  stateLineToQuestState,
  type StateLineKind,
} from "./helpers.ts"

/** Isolated 1s live elapsed span so parent rows never re-render every second. */
function LiveElapsed({ since, now: overrideNow }: { since: number; now?: number }) {
  const now = useClock(overrideNow)
  return <>{formatSince(since, now)}</>
}

export function QuestAnchor({ q, guest, children, className }: { q: Quest; guest: boolean; children: ReactNode; className?: string }) {
  return guest ? <span className={className}>{children}</span> : <a className={className} href={`#${questPath(q)}`}>{children}</a>
}

function outcomeStateLabel(q: Quest, guest: boolean, live?: string): { text: string; tone: Tone; live?: boolean; pulse?: boolean } {
  if (!guest && needs(q)) {
    if (q.wants) return { text: "Choose model", tone: "you" }
    if (q.state === "asking") return { text: "Needs Go", tone: "you" }
    if (q.state === "push?") return { text: "Ready to ship", tone: "you" }
    return { text: "Stuck", tone: "you" }
  }
  switch (q.state) {
    case "posted": return { text: "Posted", tone: "run", pulse: true }
    case "planning": return { text: "Planning", tone: "run", pulse: true }
    case "working": return { text: isBehind(q) ? "Queued" : "Being built", tone: isBehind(q) ? "wait" : "run", pulse: !isBehind(q) }
    case "judging": return { text: isShortCheck(q) ? "Checking" : q.round > 1 ? `Angel, round ${q.round}` : "With the Angel", tone: "run", pulse: true }
    case "pushing": return { text: "Shipping", tone: "run", pulse: true }
    case "going": return { text: "Going live", tone: "run", pulse: true }
    case "delivered": {
      const text = deliveryLabel(q, live)
      return { text, tone: text === "Live" ? "run" : "calm", live: text === "Live" }
    }
    case "paused": return { text: "Paused", tone: "wait" }
    case "stopped": return { text: q.joined !== undefined ? "Joined" : q.undo ? "Taken back" : "Stopped", tone: "calm" }
    case "stuck": return { text: "Stuck", tone: "bad" }
    default: return { text: badge(q, { guest }), tone: "calm" }
  }
}

export function MessageOutcome({
  m,
  projects,
  quests,
  guest,
  reading,
  mine,
  hideAnswered,
}: {
  m: MessageDoc
  projects: readonly Project[]
  quests: readonly Quest[]
  guest: boolean
  reading?: boolean
  mine?: boolean
  hideAnswered?: boolean
}) {
  if (awaitingLink(m)) {
    return (
      <span className="gchat-signs">
        <span className="gchat-sign">Saved · Waiting for a quest link</span>
        <FailedNoteRetry m={m} projects={projects} guest={guest} reading={reading} mine={mine} />
      </span>
    )
  }
  if (m.state === "failed") {
    return (
      <span className="gchat-signs">
        <span className="gchat-sign" data-tone="bad">
          <Glyph name="close" size={11} />
          <span>Not answered</span>
        </span>
        <FailedNoteRetry m={m} projects={projects} guest={guest} reading={reading} mine={mine} />
      </span>
    )
  }

  const p = projects.find(x => x.id === m.project)
  const run = [p?.god, p?.memberGod].find(r => r && !r.ended) ?? p?.god
  const isReading = reading || (!!run && !run.ended && (p?.reading?.includes(m.id) ?? false))

  if (m.note === "open") {
    if (run && m.missed) {
      return (
        <span className="gchat-signs">
          <span className="gchat-sign" data-tone="you">
            <span className="gchat-sign-dot" aria-hidden="true" />
            <span>Asking again</span>
          </span>
        </span>
      )
    }
    if (isReading) {
      return (
        <span className="gchat-signs">
          <span className="gchat-sign" data-tone="run">
            <span className="gchat-sign-dot gchat-sign-pulse" aria-hidden="true" />
            <span>Read</span>
          </span>
        </span>
      )
    }
    return (
      <span className="gchat-signs">
        <span className="gchat-sign" data-tone="wait">
          <span className="gchat-sign-dot" aria-hidden="true" />
          <span>Sent</span>
        </span>
      </span>
    )
  }

  const b = m.became
  if (!b) return null
  const q = b.quest ? quests.find(x => x.id === b.quest) : undefined
  if (q) {
    const st = outcomeStateLabel(q, guest, projects.find(project => project.id === q.project)?.live)
    const numLabel = guest
      ? (b.kind === "steer" ? "Improved" : b.kind === "same" ? "Already a quest" : "Quest")
      : (b.kind === "steer" ? `Improved #${q.n}` : b.kind === "same" ? `#${q.n} has it` : `Quest ${q.n}`)
    const also = (b.also ?? []).flatMap(a => { const o = quests.find(x => x.id === a.quest); return o ? [{ o, kind: a.kind }] : [] })
    return (
      <span className="gchat-signs">
        <QuestAnchor q={q} guest={guest} className="gchat-sign">
          <span>{numLabel}</span>
        </QuestAnchor>
        <QuestAnchor q={q} guest={guest} className="gchat-sign">
          <span
            className={`gchat-sign-dot${st.pulse ? " gchat-sign-pulse" : ""}`}
            style={{ color: st.tone === "you" ? "var(--gold)" : st.tone === "run" || st.live ? "var(--blood-bright)" : "currentColor" }}
            aria-hidden="true"
          />
          <span>{st.text}</span>
        </QuestAnchor>
        {also.map(({ o, kind }) => (
          <QuestAnchor key={o.id} q={o} guest={guest} className="gchat-sign">
            <span>{kind === "steer" ? "Improved" : kind === "same" ? "Has it" : "Quest"}{guest ? "" : ` #${o.n}`}</span>
          </QuestAnchor>
        ))}
      </span>
    )
  }

  if (b.kind === "answer") {
    if (hideAnswered) return null
    return (
      <span className="gchat-signs">
        <span className="gchat-sign" data-tone="calm">
          <Glyph name="check" size={11} />
          <span>Answered</span>
        </span>
      </span>
    )
  }

  if (b.kind === "dropped") {
    return (
      <span className="gchat-signs">
        <Tip text={b.why ? `Set aside: ${b.why}` : "Set aside by the God."} tone="wait">
          <span className="gchat-sign" data-tone="wait">
            <span>{b.why ? `Set aside: ${firstSentenceOf(b.why, 48)}` : "Set aside"}</span>
          </span>
        </Tip>
      </span>
    )
  }

  return (
    <span className="gchat-signs">
      <span className="gchat-sign" data-tone="calm">
        <span>On a quest</span>
      </span>
    </span>
  )
}

export function SavedLine({ saved }: { saved?: readonly SavedFile[] }) {
  if (!saved?.length) return null
  return (
    <p className="meta gchat-msg-meta saved-line">
      {saved.map((s, i) => (
        <span key={s.id || `${s.path}-${i}`} className="saved-item">
          {s.error
            ? <>Not saved ({s.path}): {s.error}</>
            : <>Saved in <a href={`#folder/${s.path.split("/").map(encodeURIComponent).join("/")}`}>{s.path}</a>{!s.pushed ? " · waits for GitHub" : null}</>}
        </span>
      ))}
    </p>
  )
}

/** What agents say is for the owner alone, so a member gets no link to it. Without anybody it is a page that is shown for a check. */
export const useInside = () => { const role = useRole(); return !role || role === "owner" }

export type StateLineProps = {
  m: MessageDoc
  kind: StateLineKind
  q?: Quest
  tasks?: Task[]
  project?: Project
  titleOf?: (n: number) => string | undefined
  isLatest: boolean
  guest: boolean
  now?: number
}

export const StateLine = memo(function StateLine({
  m,
  kind,
  q,
  tasks = [],
  project,
  titleOf,
  isLatest,
  guest,
  now,
}: StateLineProps) {
  const lineCite = m.text
    ? citeAttr({
        message: m.id,
        sourceAt: m.at,
        project: m.project,
        where: q ? (guest ? q.title : `Quest ${q.n}: ${q.title}`) : "God",
        from: "god",
      })
    : {}
  const modelNames = useLimitNames(q, isLatest && !guest && !project?.archived)
  const twoLines = isLatest && kind === "done" && q?.state === "delivered" ? deliveryLinesOf(m) : undefined
  if (twoLines) {
    return (
      <div className="gchat-sline" data-kind={kind} data-two="true" data-latest="true">
        <StateIcon state={stateLineToQuestState[kind]} size={14} />
        <div className="gchat-sline-body" {...lineCite}>
          <span className="gchat-sline-text">{twoLines[0]}</span>
          <span className="gchat-sline-look">{twoLines[1]}</span>
        </div>
        <time className="gchat-sline-time">{clock(m.at)}</time>
      </div>
    )
  }
  const words = isLatest && q
    ? asAngel(line(
        say(q, tasks, {
          modelNames,
          guest,
          ask: project ? project.push === "ask" : undefined,
          live: project?.live,
          archived: !!project?.archived,
          title: titleOf,
          now,
        }),
      ))
    : firstStoredLine(m) || (q ? (q.n !== undefined && !guest ? `Quest ${q.n}: ${q.title}` : q.title) : "Quest updated")
  const iconState = isLatest && q ? q.state : stateLineToQuestState[kind]
  const href = q && !guest ? `#${questPath(q)}` : undefined
  return (
    <div className="gchat-sline" data-kind={kind} data-latest={isLatest || undefined}>
      <StateIcon state={iconState} size={14} />
      <div className="gchat-sline-body" {...lineCite}>
        {!isLatest && href ? (
          <a className="gchat-sline-text" href={href} draggable={false}>{words}</a>
        ) : (
          <span className="gchat-sline-text">{words}</span>
        )}
      </div>
      <time className="gchat-sline-time">{clock(m.at)}</time>
    </div>
  )
})

/** Compact collapsible line in chat for to-do list changes (not a bubble, never shown to guests or in rooms). */
export const TodoChangeLine = memo(function TodoChangeLine({
  m,
  projectId,
  defaultOpen = false,
}: {
  m: MessageDoc
  projectId: string
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const items = m.todos ?? []
  if (!items.length) return null
  const summary = summarizeTodoLines(items) || m.text || "To-do updated"
  return (
    <div className="gchat-todo-line" data-todo-line="" data-msg={m.id}>
      <button
        type="button"
        className="gchat-todo-toggle"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        <span className="gchat-todo-toggle-text">{summary}</span>
        <time className="gchat-sline-time">{clock(m.at)}</time>
        <span className="gchat-todo-chev" data-open={open || undefined} aria-hidden="true"><Icon name="down" size={14} /></span>
      </button>
      {open && (
        <div className="gchat-todo-details">
          <ul className="gchat-todo-items">
            {items.map((it, i) => (
              <li key={`${it.what}-${i}`} className="gchat-todo-item">
                <span className="gchat-todo-what">{todoLineLabel(it.what)}:</span>
                <span>{it.text}</span>
              </li>
            ))}
          </ul>
          <a className="gchat-todo-open-link" href={`#w/${projectId}/todo`}>
            Open To-do
          </a>
        </div>
      )}
    </div>
  )
})

/** Compact line in chat for a to-do wake note from Ichor (not an owner bubble, keeps its note state). */
export const TodoWakeLine = memo(function TodoWakeLine({
  m,
  todos,
  projects,
  quests,
  guest,
}: {
  m: MessageDoc
  todos?: readonly Todo[]
  projects: readonly Project[]
  quests: readonly Quest[]
  guest: boolean
}) {
  if (guest) return null
  const title = wakeTodoTitle(m, todos)
  return (
    <div className="gchat-sline gchat-todo-wake" data-todo-wake="" data-msg={m.id}>
      <div className="gchat-sline-body">
        <span className="gchat-sline-text">Due: {title}</span>
        {(m.note || m.became || m.state === "failed") && (
          <div className="gchat-todo-wake-meta">
            <MessageOutcome m={m} projects={projects} quests={quests} guest={guest} />
          </div>
        )}
      </div>
      <time className="gchat-sline-time">{clock(m.at)}</time>
    </div>
  )
})

export type WorkingProps = {
  thinking: { project: Project; run: Run }[]
  typing?: string[]
  guest?: boolean
  /** Optional internal Ichor agent page resolver. */
  agentHref?: (run: Run) => string | undefined
  now?: number
}

function workingStage(p: Project, run: Run): string {
  const follow = run.turn?.follow?.kind
  if (follow === "read") return "reading workspace files…"
  if (follow === "near") return "checking existing quests…"
  if (follow === "save-refused" || follow === "answer-only") return "updating reply…"
  if (run.turn?.toolAsks) return "formatting options…"
  const noteCount = p.reading?.length ?? 0
  if (noteCount > 1) return `${noteCount} notes · working…`
  return "working…"
}

export const Working = memo(function Working({
  thinking,
  typing = [],
  guest = false,
  agentHref,
  now: overrideNow,
}: WorkingProps) {
  const inside = useInside()
  const active = thinking.length > 0
  if (!active && !typing.length) return null

  return (
    <div className="gchat-working-list">
      {thinking.map(({ project: p, run }) => {
        const stage = workingStage(p, run)
        const modelText = !guest && run.model ? shortModel(run.model) : undefined
        const internalHref = !guest && inside
          ? safeInternalAgentHref(agentHref ? agentHref(run) : (run.started ? godTurnHref(p.id, run.started) : undefined))
          : undefined
        const devMeta = !guest ? [run.server, modelText].filter(Boolean).join(" · ") : ""
        return (
          <div key={p.id} className="gchat-working" role="status" aria-live="polite">
            <span className="gchat-working-dots" aria-hidden="true">
              <i /><i /><i />
            </span>
            <span className="gchat-working-text">
              God · {stage}
              {devMeta && <span className="gchat-working-meta">{devMeta}</span>}
            </span>
            {internalHref && (
              <a className="agent-open gchat-agent-link" href={internalHref}>Open</a>
            )}
            <span className="gchat-working-time">
              <LiveElapsed since={run.started} now={overrideNow} />
            </span>
          </div>
        )
      })}
      {typing.length > 0 && (
        <p className="gchat-typing" role="status">
          {typing.join(", ")} {typing.length === 1 ? "is" : "are"} typing…
        </p>
      )}
    </div>
  )
})
