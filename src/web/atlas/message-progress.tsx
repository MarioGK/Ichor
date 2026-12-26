/**
 * Compact live progress list shown directly above the map chat composer.
 * Tracks outgoing and recent messages without inventing percentages or duplicating question controls.
 */
import { useState } from "react"
import type { Message, Project, Quest } from "../../types.ts"
import { OutboxCites } from "../cite.tsx"
import { Button, Glyph, Tag } from "../game/kit.tsx"
import { FailedNoteRetry } from "../game/note-retry.tsx"
import type { Tone } from "../game/types.ts"
import { removeQueued, type OutboxItem } from "../outbox.ts"
import { OutboxReplyLine } from "../reply.tsx"
import { questPath } from "../ui.tsx"
import type { MessageProgress } from "./message-progress.ts"
import css from "./message-progress.css" with { type: "text" }

const ACTIVE_STAGES = new Set<MessageProgress["stage"]>([
  "sending",
  "waiting",
  "processing",
  "clarification",
  "failed",
])

const MAX_RESOLVED = 3

type StageView = {
  label: string
  tone: Tone
  pulse?: boolean
  shape?: "dot" | "check" | "none"
}

function stageView(row: MessageProgress, open: boolean): StageView {
  const queuedOffline = !open && !!row.queued && !row.queued.wrong
  switch (row.stage) {
    case "sending":
      return queuedOffline
        ? { label: "Waiting for connection", tone: "wait", shape: "dot" }
        : { label: "Sending", tone: "run", pulse: true, shape: "dot" }
    case "waiting":
      return queuedOffline
        ? { label: "Waiting for connection", tone: "wait", shape: "dot" }
        : { label: row.queued ? "Queued" : "Waiting", tone: "wait", shape: "dot" }
    case "processing":
      return { label: "Processing", tone: "run", pulse: open, shape: "dot" }
    case "clarification":
      return { label: "Needs answer", tone: "you", shape: "dot" }
    case "failed":
      return { label: "Failed", tone: "bad", shape: "dot" }
    case "answered":
      return { label: "Answered", tone: "done", shape: "check" }
    case "created":
      return { label: row.quests.length > 1 ? "Quests created" : "Quest created", tone: "done", shape: "check" }
    case "updated":
      return { label: row.quests.length > 1 ? "Quests updated" : "Quest updated", tone: "done", shape: "check" }
    case "matched":
      return { label: "Matched", tone: "calm", shape: "none" }
    case "dropped":
      return { label: "Not used", tone: "calm", shape: "none" }
  }
}

function filesSummary(queued: OutboxItem | undefined): string | undefined {
  if (!queued) return undefined
  const count = queued.media?.length ?? queued.files?.length ?? 0
  if (!count) return undefined
  if (count === 1) return queued.files?.[0]?.name ? `1 file: ${queued.files[0].name}` : "1 attached file"
  return `${count} attached files`
}

function rowPreview(row: MessageProgress): string {
  const text = row.preview.trim()
  if (text) return text
  const count = row.queued?.media?.length ?? row.queued?.files?.length ?? 0
  if (count > 0) {
    return count === 1 ? (row.queued?.files?.[0]?.name ?? "1 attached file") : `${count} attached files`
  }
  const citeCount = row.queued?.cites?.length ?? 0
  if (citeCount === 1) return "Cited a passage"
  if (citeCount > 1) return `Cited ${citeCount} passages`
  return "Message"
}

function MessageProgressRow({
  row,
  project,
  projects,
  open,
  person,
  guest,
  onEdit,
  onOpenQuestion,
}: {
  row: MessageProgress
  project: Project
  projects: readonly Project[]
  open: boolean
  person?: string
  guest: boolean
  onEdit: (m: OutboxItem) => void
  onOpenQuestion?: (messageId: string) => void
}) {
  const view = stageView(row, open)
  const files = filesSummary(row.queued)
  const reason = row.reason && row.reason !== view.label ? row.reason : undefined
  const message: Message | undefined = row.message
  const isMine = !!message && !!person && message.from === "you" && (!message.by || message.by === person)
  const reading = !!message && !!project.reading?.includes(message.id)
  const showRefusedActions = !!row.queued?.wrong
  const questionId = row.stage === "clarification" ? row.reply?.id : undefined
  const showClarification = !!questionId && !!onOpenQuestion
  const showRetry = row.stage === "failed" && !!message && !row.queued
  const hasActions = showRefusedActions || showClarification || showRetry
  const quests: Quest[] = row.quests
  const hasLinks = quests.length > 0 || !!row.reply

  return (
    <li
      className="atlas-mp-row"
      data-stage={row.stage}
      data-message-id={row.id}
      role="status"
    >
      <div className="atlas-mp-main">
        {row.queued?.re && <OutboxReplyLine re={row.queued.re} />}
        {row.queued?.cites?.length ? <OutboxCites cites={row.queued.cites} /> : null}
        <div className="atlas-mp-top">
          <span className="atlas-mp-preview" title={rowPreview(row)}>{rowPreview(row)}</span>
          <Tag
            className="atlas-mp-status"
            tone={view.tone}
            size="sm"
            pulse={view.pulse}
            shape={view.shape}
          >
            {view.label}
          </Tag>
        </div>
        {files && <span className="atlas-mp-files">{files}</span>}
        {reason && <span className="atlas-mp-reason">{reason}</span>}
        {hasLinks && (
          <div className="atlas-mp-links">
            {quests.map(q => (
              <a key={q.id} className="atlas-mp-link" href={`#${questPath(q)}`}>
                <Glyph name="quests" size={12} />
                <span className="atlas-mp-link-text">#{q.n} {q.title}</span>
              </a>
            ))}
            {row.reply && (
              <a className="atlas-mp-link" href={`#w/${project.id}/chat/${row.reply.id}`}>
                <Glyph name="chat" size={12} />
                <span className="atlas-mp-link-text">View reply</span>
              </a>
            )}
          </div>
        )}
      </div>

      {hasActions && (
        <div className="atlas-mp-actions">
          {showClarification && (
            <Button
              kind="you"
              size="sm"
              onClick={() => onOpenQuestion(questionId)}
            >
              Answer
            </Button>
          )}
          {showRetry && (
            <FailedNoteRetry
              m={message!}
              projects={projects}
              guest={guest}
              reading={reading}
              mine={isMine}
            />
          )}
          {showRefusedActions && (
            <>
              <Button
                kind="quiet"
                size="sm"
                feelKind={false}
                onClick={() => onEdit(row.queued!)}
              >
                Edit
              </Button>
              <Button
                kind="quiet"
                size="sm"
                feelKind={false}
                onClick={() => removeQueued(row.queued!.id)}
              >
                Delete
              </Button>
            </>
          )}
        </div>
      )}
    </li>
  )
}

export function MessageProgressList({
  project,
  projects,
  rows,
  open,
  person,
  guest,
  onEdit,
  onOpenQuestion,
}: {
  project: Project
  projects: readonly Project[]
  rows: readonly MessageProgress[]
  open: boolean
  person?: string
  guest: boolean
  onEdit: (m: OutboxItem) => void
  onOpenQuestion?: (messageId: string) => void
}) {
  const [historyOpen, setHistoryOpen] = useState(false)

  const seen = new Set<string>()
  const active: MessageProgress[] = []
  const resolved: MessageProgress[] = []
  for (const row of rows) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    if (ACTIVE_STAGES.has(row.stage)) active.push(row)
    else resolved.push(row)
  }

  const recent = [...resolved].sort((a, b) => b.at - a.at).slice(0, MAX_RESOLVED)
  if (!active.length && !recent.length) return null

  return (
    <section className="atlas-mp" aria-label="Message progress" data-offline={!open || undefined}>
      <style>{css}</style>
      {active.length > 0 && (
        <>
          <div className="atlas-mp-head">
            <span className="atlas-mp-title">Messages</span>
            <span className="atlas-mp-count">{active.length}</span>
            {!open && (
              <Tag className="atlas-mp-offline" tone="wait" size="sm" shape="dot">
                Offline
              </Tag>
            )}
          </div>
          <ul className="atlas-mp-list" aria-label="Active messages">
            {active.map(row => (
              <MessageProgressRow
                key={row.id}
                row={row}
                project={project}
                projects={projects}
                open={open}
                person={person}
                guest={guest}
                onEdit={onEdit}
                onOpenQuestion={onOpenQuestion}
              />
            ))}
          </ul>
        </>
      )}

      {recent.length > 0 && (
        <details
          className="atlas-mp-history"
          open={historyOpen}
          onToggle={e => setHistoryOpen(e.currentTarget.open)}
        >
          <summary className="atlas-mp-history-sum">
            <Glyph name="down" size={12} className="atlas-mp-history-arrow" />
            <span>Recent ({recent.length})</span>
            {!open && !active.length && (
              <Tag className="atlas-mp-offline" tone="wait" size="sm" shape="dot">
                Offline
              </Tag>
            )}
          </summary>
          <ul className="atlas-mp-list atlas-mp-history-list" aria-label="Recent messages">
            {recent.map(row => (
              <MessageProgressRow
                key={row.id}
                row={row}
                project={project}
                projects={projects}
                open={open}
                person={person}
                guest={guest}
                onEdit={onEdit}
                onOpenQuestion={onOpenQuestion}
              />
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}
