/**
 * Stream entry renderer and live Speaking rows for ChatView.
 */
import { Fragment, memo, type ComponentType, type KeyboardEvent, type RefObject } from "react"
import type { Media, Message as MessageDoc, Project, Quest, ReplyRef, Routine, Task, Todo, User } from "../../../types.ts"
import { FreshLine } from "../../fresh.tsx"
import type { Target } from "../../outbox.ts"
import { agentHref as internalAgentHref } from "../../places.ts"
import { streamForMessage, useSaying } from "../../saying.ts"
import type { Usual } from "../../../status.ts"
import { DayMark } from "./needs-bar.tsx"
import { QuestLine } from "./quest-line.tsx"
import { ChatRowShell } from "./row-shell.tsx"
import { StateLine, TodoChangeLine, TodoWakeLine } from "./status-lines.tsx"
import type { ChatStreamEntry } from "./stream.tsx"
import type { ActionableEntry, JumpTarget, MessageComponentProps } from "./types.ts"

const NO_QUESTS: Quest[] = [], NO_MEDIA: Media[] = [], NO_MESSAGES: MessageDoc[] = [], EMPTY_TASKS: Task[] = []
const agentHrefCache = new Map<string, (r: { thread?: string }) => string | undefined>()
function cachedAgentHref(projectId: string, questId: string) {
  const key = `${projectId}\0${questId}`
  let fn = agentHrefCache.get(key)
  if (!fn) {
    const scope = { at: "w" as const, id: projectId }
    fn = r => (r.thread ? internalAgentHref(scope, questId, r.thread) : undefined)
    if (agentHrefCache.size >= 512) agentHrefCache.delete(agentHrefCache.keys().next().value!)
    agentHrefCache.set(key, fn)
  }
  return fn
}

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
  heldKey?: string
  resetKey: string
  setRovingKey: (k: string | undefined) => void
  entryInfo: (it: ActionableEntry) => { who: string; preview: string; isMine: boolean; itemLabel: string; replyLabel: string; copyLabel: string }
  onItemKeyDown: (it: ActionableEntry, e: KeyboardEvent<HTMLDivElement>) => void
  startReply: (it: ActionableEntry) => void
  replyAskMessage: (m: MessageDoc) => void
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
  titleOfByProject: Map<string, (n: number) => string | undefined>
  usualByProject: Map<string, Usual>
  tasksByQuest: Map<string, Task[]>
}) {
  const {
    it, MessageComponent, itemRefs, activeRovingKey, heldKey, resetKey,
    setRovingKey, entryInfo, onItemKeyDown, startReply, replyAskMessage, doCopy,
    archived, visitLineKey, flashed, activeJump, guest, owners, routines, todos, media, wrong,
    liveOpen, allProjects, allQuests, allUsers, messages, meId, named, chat, target, sentWishes,
    onOpenReply, markOnDraft, projectById, titleOfByProject, usualByProject, tasksByQuest,
  } = opts
  if (it.kind === "day") return <DayMark key={it.key} at={it.at} count={it.count} />
  if (it.kind === "fresh") {
    return <FreshLine key={it.key} line={it.line} guest={guest} routine={!guest && it.line.routine ? routines.find(r => r.id === it.line.routine) : undefined} />
  }
  if (it.kind === "todo-line") return owners ? <TodoChangeLine key={it.key} m={it.message} projectId={it.message.project} /> : null

  const info = entryInfo(it)
  const shellProps = {
    entry: it,
    itemRefs,
    dataStream: it.kind === "quest" ? undefined : streamForMessage(it.message.id),
    held: heldKey === it.key,
    roving: activeRovingKey === it.key,
    archived,
    resetKey,
    itemLabel: info.itemLabel,
    replyLabel: info.replyLabel,
    copyLabel: info.copyLabel,
    onFocusItem: setRovingKey,
    onItemKeyDown,
    onStartReply: startReply,
    onCopy: doCopy,
  }
  const newRule = visitLineKey === it.key ? (
    <div className="new-line" data-new-line="" role="separator" aria-label="New since your last visit"><span>New since your last visit</span></div>
  ) : null

  if (it.kind === "quest") {
    return (
      <Fragment key={it.key}>
        {newRule}
        <ChatRowShell
          {...shellProps}
          className="gchat-item gchat-item-quest"
          dataAttached={it.attached || undefined}
          dataFlash={flashed === it.key ? "true" : undefined}
        >
          <QuestLine
            q={it.quest}
            hideBuilt={it.hideBuilt}
            project={projectById.get(it.quest.project)}
            usualMap={usualByProject.get(it.quest.project)}
            etaModel={usualByProject.get(it.quest.project)?.forecast?.model}
            titleOf={titleOfByProject.get(it.quest.project)}
            history={it.history}
            latestLine={it.latestLine}
            focusedMsgId={flashed}
            revealMsgId={activeJump?.messageId}
            revealQuest={activeJump?.source === "cite" && activeJump.questId === it.quest.id && (activeJump.citePart === "built" || activeJump.citePart === "plan")}
            agentHref={!guest && !it.quest.may ? cachedAgentHref(it.quest.project, it.quest.id) : undefined}
          />
        </ChatRowShell>
      </Fragment>
    )
  }
  if (it.kind === "line") {
    const q = it.quest
    return (
      <Fragment key={it.key}>
        {newRule}
        <ChatRowShell
          {...shellProps}
          className="gchat-item gchat-item-line"
          dataMsg={it.message.id}
          dataFlash={flashed === it.key ? "true" : undefined}
        >
          <StateLine m={it.message} kind={it.lineKind} q={q} tasks={q ? tasksByQuest.get(q.id) ?? EMPTY_TASKS : EMPTY_TASKS} project={q ? projectById.get(q.project) : undefined} titleOf={q ? titleOfByProject.get(q.project) : undefined} isLatest={it.isLatest} guest={guest} />
        </ChatRowShell>
      </Fragment>
    )
  }
  if (it.kind === "todo-wake") {
    return owners ? (
      <Fragment key={it.key}>
        {newRule}
        <ChatRowShell
          {...shellProps}
          className="gchat-item gchat-item-line"
          dataMsg={it.message.id}
          dataFlash={flashed === it.key ? "true" : undefined}
        >
          <TodoWakeLine m={it.message} todos={todos} projects={allProjects} quests={allQuests} guest={guest} />
        </ChatRowShell>
      </Fragment>
    ) : null
  }
  const needsMessages = Boolean(
    it.message.re
    || it.message.cites?.length
    || (guest && it.message.from === "god" && it.message.asks && !it.message.to),
  )
  return (
    <Fragment key={it.key}>
      {newRule}
      <ChatRowShell
        {...shellProps}
        className={`gchat-item gchat-item-msg${info.isMine ? " gchat-item-me" : ""}${it.follows && !newRule ? " gchat-item-follows" : ""}`}
        dataMsg={it.message.id}
        dataFlash={flashed === it.message.id ? "true" : undefined}
      >
        <MessageComponent
          m={it.message}
          users={allUsers}
          projects={allProjects}
          quests={allQuests}
          media={media}
          messages={needsMessages ? messages : undefined}
          meId={meId}
          names={named}
          follows={it.follows && !newRule}
          guest={guest}
          archived={archived}
          chat={chat}
          target={target}
          sentWishes={it.message.wishes?.length ? sentWishes : undefined}
          needsAnswer={it.needsAnswer}
          connected={liveOpen}
          wrong={wrong}
          compactQuests={it.compactQuests}
          focused={flashed === it.message.id || (activeJump?.source === "cite" && activeJump.messageId === it.message.id)}
          onReplyAsk={replyAskMessage}
          onOpenReply={onOpenReply}
          onMark={archived ? undefined : markOnDraft}
        />
      </ChatRowShell>
    </Fragment>
  )
}
