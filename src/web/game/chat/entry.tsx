/**
 * Stream entry renderer and live Speaking rows for ChatView.
 */
import { Fragment, memo, type ComponentType, type KeyboardEvent, type RefObject } from "react"
import type { Media, Message as MessageDoc, Project, Quest, ReplyRef, Routine, Task, Todo, User } from "../../../types.ts"
import { focusComposer as focusChatComposer } from "../../composer.tsx"
import { FreshLine } from "../../fresh.tsx"
import type { Target } from "../../outbox.ts"
import { agentHref as internalAgentHref } from "../../places.ts"
import { ItemActions } from "../../reply.tsx"
import { streamForMessage, useSaying } from "../../saying.ts"
import type { Usual } from "../../../status.ts"
import { messageActions } from "./message-actions.ts"
import { DayMark } from "./needs-bar.tsx"
import { QuestLine } from "./quest-line.tsx"
import { StateLine, TodoChangeLine, TodoWakeLine } from "./status-lines.tsx"
import type { ChatStreamEntry } from "./stream.tsx"
import type { ActionableEntry, JumpTarget, MessageComponentProps } from "./types.ts"

const NO_QUESTS: Quest[] = [], NO_MEDIA: Media[] = [], NO_MESSAGES: MessageDoc[] = []

/** The God's answer while it is written. It looks like the finished message, which takes its place. */
export const Speaking = memo(function Speaking({
  project,
  users,
  projects,
  meId,
  MessageComponent,
}: {
  project?: string
  users: User[]
  projects: Project[]
  meId?: string
  MessageComponent: ComponentType<MessageComponentProps>
}) {
  const said = useSaying().filter(s => s.project === project && !s.questChat)
  return said.map(s => (
    <div key={s.key} data-stream={s.key} className="gchat-item gchat-item-msg gchat-speaking" aria-live="off" aria-busy="true">
      <MessageComponent
        m={{ id: s.key, project: s.project, from: "god", text: s.text, at: s.at }}
        users={users}
        projects={projects}
        quests={NO_QUESTS}
        media={NO_MEDIA}
        messages={NO_MESSAGES}
        meId={meId}
        guest
        defaultExpanded
      />
    </div>
  ))
})

export function renderChatEntry(opts: {
  it: ChatStreamEntry
  MessageComponent: ComponentType<MessageComponentProps>
  itemRefs: RefObject<Map<string, HTMLDivElement>>
  activeRovingKey?: string
  hoveredKey?: string
  focusedKey?: string
  heldKey?: string
  setHoveredKey: (next: string | undefined | ((prev: string | undefined) => string | undefined)) => void
  setFocusedKey: (next: string | undefined | ((prev: string | undefined) => string | undefined)) => void
  setRovingKey: (k: string | undefined) => void
  entryInfo: (it: ActionableEntry) => { who: string; preview: string; isMine: boolean; itemLabel: string; replyLabel: string; copyLabel: string }
  onItemKeyDown: (it: ActionableEntry, e: KeyboardEvent<HTMLDivElement>) => void
  startReply: (it: ActionableEntry) => void
  doCopy: (it: ActionableEntry) => Promise<void>
  archived: boolean
  visitLineKey?: string
  flashed?: string
  activeJump?: JumpTarget
  guest: boolean
  owners?: ReadonlySet<string>
  routines: Routine[]
  todos: Todo[]
  media: Media[]
  wrong: string
  liveOpen: boolean
  allProjects: Project[]
  allQuests: Quest[]
  allUsers: User[]
  messages: MessageDoc[]
  meId?: string
  named: string[]
  chat: string
  target: () => Target
  sentWishes?: ReadonlySet<string>
  onOpenReply: (re: ReplyRef, viaKeyboard?: boolean) => void
  markOnDraft: (file: File) => true | string | Promise<true | string>
  projectById: Map<string, Project>
  titleByProject: Map<string, Map<number, string>>
  usualByProject: Map<string, Usual>
  tasksByQuest: Map<string, Task[]>
}) {
  const {
    it, MessageComponent, itemRefs, activeRovingKey, hoveredKey, focusedKey, heldKey,
    setHoveredKey, setFocusedKey, setRovingKey, entryInfo, onItemKeyDown, startReply, doCopy,
    archived, visitLineKey, flashed, activeJump, guest, owners, routines, todos, media, wrong,
    liveOpen, allProjects, allQuests, allUsers, messages, meId, named, chat, target, sentWishes,
    onOpenReply, markOnDraft, projectById, titleByProject, usualByProject, tasksByQuest,
  } = opts
  if (it.kind === "day") return <DayMark key={it.key} at={it.at} count={it.count} />
  if (it.kind === "fresh") {
    return <FreshLine key={it.key} line={it.line} guest={guest} routine={!guest && it.line.routine ? routines.find(r => r.id === it.line.routine) : undefined} />
  }
  if (it.kind === "todo-line") return owners ? <TodoChangeLine key={it.key} m={it.message} projectId={it.message.project} /> : null

  const info = entryInfo(it)
  const showTools = hoveredKey === it.key || focusedKey === it.key
  const itemProps = {
    ref: (el: HTMLDivElement | null) => {
      if (!el) { itemRefs.current.delete(it.key); return }
      itemRefs.current.set(it.key, el)
      if (it.kind !== "quest") messageActions.set(el, {
        reply: archived ? undefined : () => startReply(it),
        copy: () => void doCopy(it),
      })
    },
    "data-item": it.key,
    "data-stream": it.kind === "quest" ? undefined : streamForMessage(it.message.id),
    "data-held": heldKey === it.key || undefined,
    tabIndex: activeRovingKey === it.key ? 0 : -1,
    "aria-label": info.itemLabel,
    onMouseEnter: () => setHoveredKey(it.key),
    onMouseLeave: () => setHoveredKey(prev => (prev === it.key ? undefined : prev)),
    onFocus: () => { setRovingKey(it.key); setFocusedKey(it.key) },
    onBlur: (e: React.FocusEvent<HTMLDivElement>) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusedKey(prev => (prev === it.key ? undefined : prev)) },
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => onItemKeyDown(it, e),
  }
  const tools = showTools ? (
    <ItemActions canReply={!archived} replyLabel={info.replyLabel} copyLabel={info.copyLabel} onReply={() => startReply(it)} onCopy={() => void doCopy(it)} />
  ) : null
  const newRule = visitLineKey === it.key ? (
    <div className="new-line" data-new-line="" role="separator" aria-label="New since your last visit"><span>New since your last visit</span></div>
  ) : null

  if (it.kind === "quest") {
    const tMap = titleByProject.get(it.quest.project)
    const qScope = { at: "w" as const, id: it.quest.project }
    return (
      <Fragment key={it.key}>
        {newRule}
        <div {...itemProps} className="gchat-item gchat-item-quest" data-attached={it.attached || undefined} data-flash={flashed === it.key ? "true" : undefined}>
          {tools}
          <QuestLine
            q={it.quest}
            hideBuilt={it.hideBuilt}
            project={projectById.get(it.quest.project)}
            usualMap={usualByProject.get(it.quest.project)}
            etaModel={usualByProject.get(it.quest.project)?.forecast?.model}
            titleOf={tMap ? n => tMap.get(n) : undefined}
            history={it.history}
            latestLine={it.latestLine}
            focusedMsgId={flashed}
            revealMsgId={activeJump?.messageId}
            revealQuest={activeJump?.source === "cite" && activeJump.questId === it.quest.id && (activeJump.citePart === "built" || activeJump.citePart === "plan")}
            agentHref={!guest && !it.quest.may ? r => (r.thread ? internalAgentHref(qScope, it.quest.id, r.thread) : undefined) : undefined}
          />
        </div>
      </Fragment>
    )
  }
  if (it.kind === "line") {
    const q = it.quest
    const tMap = q ? titleByProject.get(q.project) : undefined
    return (
      <Fragment key={it.key}>
        {newRule}
        <div {...itemProps} className="gchat-item gchat-item-line" data-msg={it.message.id} data-flash={flashed === it.key ? "true" : undefined}>
          {tools}
          <StateLine m={it.message} kind={it.lineKind} q={q} tasks={q ? tasksByQuest.get(q.id) ?? [] : []} project={q ? projectById.get(q.project) : undefined} titleOf={tMap ? n => tMap.get(n) : undefined} isLatest={it.isLatest} guest={guest} />
        </div>
      </Fragment>
    )
  }
  if (it.kind === "todo-wake") {
    return owners ? (
      <Fragment key={it.key}>
        {newRule}
        <div {...itemProps} className="gchat-item gchat-item-line" data-msg={it.message.id} data-flash={flashed === it.key ? "true" : undefined}>
          {tools}
          <TodoWakeLine m={it.message} todos={todos} projects={allProjects} quests={allQuests} guest={guest} />
        </div>
      </Fragment>
    ) : null
  }
  return (
    <Fragment key={it.key}>
      {newRule}
      <div {...itemProps} className={`gchat-item gchat-item-msg${info.isMine ? " gchat-item-me" : ""}${it.follows && !newRule ? " gchat-item-follows" : ""}`} data-msg={it.message.id} data-flash={flashed === it.key ? "true" : undefined}>
        {tools}
        <MessageComponent
          m={it.message}
          users={allUsers}
          projects={allProjects}
          quests={allQuests}
          media={media}
          messages={messages}
          meId={meId}
          names={named}
          follows={it.follows && !newRule}
          guest={guest}
          archived={archived}
          chat={chat}
          target={target}
          sentWishes={sentWishes}
          needsAnswer={it.needsAnswer}
          connected={liveOpen}
          wrong={wrong}
          compactQuests={it.compactQuests}
          focused={flashed === it.message.id || (activeJump?.source === "cite" && activeJump.messageId === it.message.id)}
          onReplyAsk={() => (archived ? focusChatComposer(chat) : startReply(it))}
          onOpenReply={onOpenReply}
          onMark={archived ? undefined : markOnDraft}
        />
      </div>
    </Fragment>
  )
}
