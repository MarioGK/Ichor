/**
 * Request composer and sender-scoped pending progress wiring for God chat.
 * Reuses the shared Composer so drafts, reply targets, attachments, voice, answer sessions,
 * and offline queue behavior remain identical across chat and reconnects.
 */
import { useMemo } from "react"
import type { Message, Project, Quest } from "../../../types.ts"
import { Composer, Outbox } from "../../composer.tsx"
import { order } from "../../live.ts"
import { useOutbox, useSendingId, type OutboxItem, type Target } from "../../outbox.ts"
import { Button } from "../kit.tsx"
import { messageProgress } from "./message-progress.ts"
import { MessageProgressList } from "./message-progress.tsx"
import type { GoldItem } from "./stream.tsx"

/** Collect open God question message IDs from the chat stream's gold items. */
export function openQuestionIds(gold: readonly GoldItem[]): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of gold) {
    if (item.kind !== "ask" || item.targetType !== "msg" || !item.targetId) continue
    if (seen.has(item.targetId)) continue
    seen.add(item.targetId)
    ids.push(item.targetId)
  }
  return ids
}

export type ChatRequestsProgressProps = {
  project: Project
  projects: readonly Project[]
  messages: readonly Message[]
  quests: readonly Quest[]
  outbox: readonly OutboxItem[]
  questionIds: readonly string[]
  sendingId?: string
  person?: string
  guest: boolean
  open: boolean
  onEdit: (m: OutboxItem) => void
  onOpenQuestion?: (messageId: string) => void
  showRecent?: boolean
}

/** Pure/SSR-friendly pending progress list computed for one person and workspace. */
export function ChatRequestsProgress({
  project,
  projects,
  messages,
  quests,
  outbox,
  questionIds,
  sendingId,
  person,
  guest,
  open,
  onEdit,
  onOpenQuestion,
  showRecent = false,
}: ChatRequestsProgressProps) {
  const questionKey = questionIds.join("\0")
  const rows = useMemo(
    () => messageProgress({
      project,
      person,
      messages,
      quests,
      outbox,
      questionIds,
      sendingId,
    }),
    [project, person, messages, quests, outbox, questionKey, sendingId],
  )
  return (
    <MessageProgressList
      project={project}
      projects={projects}
      rows={rows}
      open={open}
      person={person}
      guest={guest}
      onEdit={onEdit}
      onOpenQuestion={onOpenQuestion}
      showRecent={showRecent}
    />
  )
}

export type ChatRequestsProps = {
  project: Project
  projects: readonly Project[]
  messages: readonly Message[]
  quests: readonly Quest[]
  questionIds: readonly string[]
  person?: string
  guest: boolean
  owners?: ReadonlySet<string>
  archived: boolean
  open: boolean
  names: string[]
  speech: boolean
  target: (text: string) => Target
  onTyping?: () => void
  onOpenQuestion?: (messageId: string) => void
}

/** Renders the chat composer with sender-scoped pending progress, or the archived bar. */
export function ChatRequests({
  project,
  projects,
  messages,
  quests,
  questionIds,
  person,
  guest,
  owners,
  archived,
  open,
  names,
  speech,
  target,
  onTyping,
  onOpenQuestion,
}: ChatRequestsProps) {
  const outbox = useOutbox()
  const sendingId = useSendingId()

  if (archived) {
    return (
      <>
        <Outbox chat={project.id} open={open} />
        <div className="archived-bar" role="status">
          <p>This workspace is archived. Nothing runs.</p>
          {owners && (
            <Button kind="main" onClick={() => order("project", { id: project.id, archived: false })}>
              Bring it back
            </Button>
          )}
        </div>
      </>
    )
  }

  return (
    <Composer
      chat={project.id}
      target={target}
      names={names}
      speech={speech}
      open={open}
      placeholder={`Write to ${project.name}`}
      onTyping={onTyping}
      renderOutbox={onEdit => (
        <ChatRequestsProgress
          project={project}
          projects={projects}
          messages={messages}
          quests={quests}
          outbox={outbox}
          questionIds={questionIds}
          sendingId={sendingId}
          person={person}
          guest={guest}
          open={open}
          onEdit={onEdit}
          onOpenQuestion={onOpenQuestion}
        />
      )}
    />
  )
}
