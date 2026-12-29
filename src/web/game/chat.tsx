/**
 * Game-HUD chat components for a God (v2).
 * Thin barrel & coordinator re-exporting modular building blocks from `./chat/*`:
 *   GodHead, NeedsBar, OffscreenNeedsBar, DayMark, Message, StateLine,
 *   TodoChangeLine, TodoWakeLine, QuestLine, QuestLineView, Working,
 *   Attachment, StreamRows, buildChatStream, useOffscreenGold, Chat
 */
import { memo, useEffect, useMemo, useState } from "react"
import { settlesAsk } from "../../needs.ts"
import { outputLead } from "../../output-format.ts"
import type { Media, Message as MessageDoc, Project, Quest, ReplyRef, User } from "../../types.ts"
import { FirstWishes } from "../add.tsx"
import { MessageBlocks } from "../blocks.tsx"
import { citeAttr, MessageCites } from "../cite.tsx"
import { feel } from "../effects/feel.ts"
import { order, useMe } from "../live.ts"
import type { Target } from "../outbox.ts"
import { godTurnHref } from "../places.ts"
import { isMine, ReplyQuote } from "../reply.tsx"
import { messageExpanded, setMessageExpanded, wasSaid } from "../saying.ts"
import { SuggestionCard } from "../suggestion.tsx"
import { clock, mark, questPath } from "../ui.tsx"
import { WentLine } from "../voice-message.tsx"
import { firstSentenceOf, foldStats, hashSigil } from "./chat/helpers.ts"
import { Attachment } from "./chat/needs-bar.tsx"
import { NoticeBanner, NoticeQuestLink, resolveNoticeQuest } from "./chat/notice.tsx"
import { MessageOutcome, SavedLine, useInside } from "./chat/status-lines.tsx"
import { useReplyFold } from "./chat/use-reply-fold.ts"
import { ChatView } from "./chat/view.tsx"
import { Glyph, SigilFrame, Tag } from "./kit.tsx"
import { GodQuestion } from "./god-question.tsx"
import { quiet } from "./later.tsx"
import { QuestionCard } from "./question.tsx"
import chatCss from "./chat.css" with { type: "text" }
import { injectStyleOnce } from "../style-once.ts"

injectStyleOnce("chat", chatCss)

export { GoLiveCard } from "./golive.tsx"
export {
  firstSentenceOf,
  foldStats,
  formatEtaBrief,
  questTone,
  serverSummary,
  stateLineKind,
  type StateLineKind,
} from "./chat/helpers.ts"
export {
  buildChatStream,
  collectGoldItems,
  ownerIds,
  StreamRows,
  type ChatStreamEntry,
  type GoldItem,
} from "./chat/stream.tsx"
export {
  Attachment,
  DayMark,
  NeedsBar,
  OffscreenNeedsBar,
  useOffscreenGold,
  type DayMarkProps,
  type NeedsBarProps,
} from "./chat/needs-bar.tsx"
export { GodHead, type GodHeadMember, type GodHeadProps } from "./chat/head.tsx"
export {
  MessageOutcome,
  SavedLine,
  StateLine,
  TodoChangeLine,
  TodoWakeLine,
  Working,
  type StateLineProps,
  type WorkingProps,
} from "./chat/status-lines.tsx"
export { QuestLine, QuestLineView, type QuestLineProps } from "./chat/quest-line.tsx"

export type MessageProps = {
  m: MessageDoc
  users: readonly User[]
  projects: readonly Project[]
  quests: readonly Quest[]
  media: readonly Media[]
  messages?: readonly MessageDoc[]
  meId?: string
  names?: string[]
  follows?: boolean
  guest?: boolean
  archived?: boolean
  chat?: string
  target?: (text: string) => Target
  sentWishes?: ReadonlySet<string>
  needsAnswer?: boolean
  focused?: boolean
  reading?: boolean
  connected?: boolean
  wrong?: string
  compactQuests?: readonly string[]
  defaultExpanded?: boolean
  onAnswerQuestion?: (questId: string, questionId: string, text: string) => boolean
  onReplyAsk?: (m: MessageDoc) => void
  /** Puts a marked picture on the message being written. */
  onMark?: (file: File) => true | string | Promise<true | string>
  onOpenReply?: (re: ReplyRef, viaKeyboard?: boolean) => void
}

type ConversationAnswerRole = NonNullable<MessageDoc["conversationAnswer"]>["role"]
type ConversationAnswerView = { name: string; role: ConversationAnswerRole; roleLabel: string }

const CONVERSATION_ANSWER_ROLES: Record<ConversationAnswerRole, string> = {
  "global-owner": "Global owner",
  "project-owner": "Project Owner",
  member: "Member",
}

function conversationAnswerOf(m: MessageDoc, god: boolean, fromProject: boolean): ConversationAnswerView | undefined {
  if (god || fromProject || m.todo || m.habit || m.wake) return undefined
  const raw = m.conversationAnswer
  if (!raw || typeof raw.name !== "string") return undefined
  const name = raw.name.trim()
  if (!name) return undefined
  const roleLabel = CONVERSATION_ANSWER_ROLES[raw.role]
  if (!roleLabel) return undefined
  return { name, role: raw.role, roleLabel }
}

function ConversationAnswerMeta({ answer }: { answer: ConversationAnswerView }) {
  return (
    <span className="gchat-msg-answer" data-conversation-answer={answer.role}>
      <b className="gchat-msg-answer-name">{answer.name}</b>
      <span aria-hidden="true"> · </span>
      <span className="gchat-msg-answer-role">{answer.roleLabel}</span>
      <span aria-hidden="true"> · </span>
      <span className="gchat-msg-answer-action">Answered</span>
    </span>
  )
}

export const Message = memo(function Message({
  m,
  users,
  projects,
  quests,
  media,
  messages,
  meId,
  names = [],
  follows = false,
  guest = false,
  archived = false,
  chat,
  target,
  sentWishes,
  needsAnswer = false,
  focused = false,
  reading = false,
  connected = true,
  wrong,
  compactQuests,
  defaultExpanded = false,
  onAnswerQuestion,
  onReplyAsk,
  onMark,
  onOpenReply,
}: MessageProps) {
  const inside = useInside()
  const god = m.from === "god"
  const user = god ? undefined : users.find(u => u.id === m.by)
  const fromProject = projects.find(p => p.id === m.by)
  const mine = !fromProject && isMine(m, meId, users)
  const answer = conversationAnswerOf(m, god, !!fromProject)
  const hasMetaOutcome = !!(
    m.habit
    || m.state === "failed"
    || m.note === "open"
    || (m.became && !(answer && m.became.kind === "answer"))
  )
  const author = fromProject ? `The God of ${fromProject.name}` : god ? "God" : user?.name ?? "Somebody"
  const quest = m.quest ? quests.find(q => q.id === m.quest && q.project === m.project) : undefined
  const agentQuestion = m.question && quest && (!quest.may || projects.some(p => p.id === quest.project && p.projectOwner)) ? quest.questions?.find(x => x.id === m.question) : undefined
  const isAsk = god && !!m.asks && (!agentQuestion || agentQuestion.state === "open")
  const notice = god && !agentQuestion && !m.suggest && m.notice ? m.notice : undefined
  const noticeQuest = notice ? resolveNoticeQuest(notice, m.project, quests) : undefined
  const linkedQuest = notice
    ? (notice.quest ? noticeQuest : (quest && quest.project === m.project ? quest : undefined))
    : quest
  const adaptiveAsk = !!(m.answers?.length || m.options?.length || m.multi)
  const scopedAsk = isAsk && !guest && needsAnswer && !m.question && !notice && !m.suggest &&
    projects.some(p => p.id === m.project && !p.archived && (p.projectOwner || adaptiveAsk))
  const ownerAsk = isAsk && !agentQuestion && !m.to && !needsAnswer && users.find(u => u.id === meId)?.role === "guest"
  const byId = ownerAsk && messages ? new Map(messages.map(msg => [msg.id, msg])) : undefined
  const waitsForOwner = ownerAsk && !(byId && messages?.some(o => o.from === "you"
    && (o.projectAnswerTo === m.id || users.find(u => u.id === o.by)?.role === "owner") && settlesAsk(o, m, byId)))

  const fold = useMemo(() => {
    if (m.suggest || !m.text) return { shouldFold: false, preview: "", extraLines: 0, extraWords: 0 }
    const f = foldStats(m.text)
    return isAsk && m.text.length <= 420 && f.extraLines <= 6 ? { ...f, shouldFold: false } : f
  }, [m.suggest, m.text, isAsk])

  const output = god && !m.asks && !m.question
  const godText = god && !agentQuestion && !m.suggest && !!m.text
  const choiceKey = `${meId ?? ""}\0${m.project}\0${m.id}`
  const savedExpanded = messageExpanded(meId, m.project, m.id)
  const initialExpanded = () =>
    focused
      ? true
      : savedExpanded !== undefined
        ? savedExpanded
        : godText || defaultExpanded || wasSaid(m.id)
  const [expandedState, setExpandedState] = useState<{ key: string; value: boolean }>(() => ({
    key: choiceKey,
    value: initialExpanded(),
  }))
  const expanded = focused || (expandedState.key === choiceKey ? expandedState.value : initialExpanded())
  if (expandedState.key !== choiceKey) {
    setExpandedState({ key: choiceKey, value: expanded })
  }
  useEffect(() => {
    if (!focused) return
    setExpandedState(prev => (prev.key === choiceKey && prev.value ? prev : { key: choiceKey, value: true }))
  }, [focused, choiceKey])
  const toggleExpanded = (next: boolean) => {
    setMessageExpanded(meId, m.project, m.id, next)
    setExpandedState({ key: choiceKey, value: next })
  }

  const { wrapRef: foldWrapRef, textRef: foldTextRef, eligible: godFoldable } = useReplyFold({
    enabled: godText,
    key: choiceKey,
    text: m.text,
  })
  const canToggle = godText ? godFoldable : fold.shouldFold
  const isFolded = canToggle && !expanded
  const showAuthor = !mine && (!follows || isAsk || !!notice || !!answer)
  const answerDateTime = answer && Number.isFinite(m.at) ? new Date(m.at).toISOString() : undefined
  const msgCite = !m.suggest && m.text
    ? citeAttr({ message: m.id, sourceAt: m.at, project: m.project, where: mine ? "You" : author, from: god ? "god" : "you" })
    : {}
  const showBody = !(m.question && quest?.may && !agentQuestion) && (isAsk || !!notice || !!m.suggest || !!m.text || !!m.media?.length)

  return (
    <div
      className="gchat-msg"
      data-from={mine ? "me" : god || fromProject ? "god" : "them"}
      data-follows={follows && !isAsk && !notice && !answer ? "true" : undefined}
      data-asks={isAsk ? "true" : undefined}
      data-notice={notice?.kind}
      data-needs-answer={needsAnswer ? "true" : undefined}
    >
      {showAuthor && (
        <p className="gchat-msg-author">
          {god || fromProject
            ? <SigilFrame src={mark} kind="workspace" tone={needsAnswer ? "you" : "run"} size={22} />
            : <SigilFrame sigil={hashSigil(user?.id ?? m.by ?? "person")} kind="person" tone="calm" size={22} />}
          {answer ? <ConversationAnswerMeta answer={answer} /> : <b>{author}</b>}
          <time className="gchat-msg-time" dateTime={answerDateTime}>{clock(m.at)}</time>
        </p>
      )}
      {m.re && (
        <ReplyQuote re={m.re} users={users} projects={projects} quests={quests} media={media} messages={messages} meId={meId} guest={guest} onOpen={onOpenReply} />
      )}
      {!!m.cites?.length && <MessageCites cites={m.cites} messages={messages} projectId={m.project} />}
      {showBody && (
        <div className="gchat-msg-body">
          {notice ? (
            <NoticeBanner
              notice={notice}
              isAsk={isAsk && !agentQuestion}
              needsAnswer={needsAnswer}
              waitsForOwner={waitsForOwner}
              replyAction={isAsk && !agentQuestion && needsAnswer && onReplyAsk ? (
                <button type="button" className="gchat-ask-reply" onClick={e => { feel("open", { el: e.currentTarget }); onReplyAsk(m) }}>
                  Reply
                </button>
              ) : undefined}
            />
          ) : isAsk && !agentQuestion && !scopedAsk && (
            <div className="gchat-ask-banner">
              <span className="gchat-ask-label">
                <Glyph name="you" size={12} />
                <span>{needsAnswer ? "Asks for your answer" : waitsForOwner ? "Waits for the owner" : "Question"}</span>
              </span>
              {needsAnswer && onReplyAsk && (
                <button type="button" className="gchat-ask-reply" onClick={e => { feel("open", { el: e.currentTarget }); onReplyAsk(m) }}>
                  Reply
                </button>
              )}
            </div>
          )}
          {agentQuestion && quest ? (
            <QuestionCard
              question={agentQuestion}
              quest={quest}
              questHref={!guest ? `#${questPath(quest)}` : undefined}
              owner={!guest}
              connected={connected}
              archived={archived}
              error={wrong}
              compact
              onAnswer={(questionId, text) =>
                onAnswerQuestion ? onAnswerQuestion(quest.id, questionId, text) : order("answer", { quest: quest.id, question: questionId, text })
              }
            />
          ) : scopedAsk ? <GodQuestion note={m} connected={connected ?? false} onMark={onMark} /> : m.suggest ? (
            <SuggestionCard m={m} />
          ) : m.text ? (
            <>
              <div
                ref={godText ? foldWrapRef : undefined}
                className="gchat-fold-wrap"
                data-folded={godText && isFolded ? "true" : undefined}
              >
                {godText && isFolded && (
                  <p className="gchat-fold-preview">{output ? firstSentenceOf(outputLead(m.text), 155) : fold.preview}</p>
                )}
                <div
                  ref={godText ? foldTextRef : undefined}
                  className="gchat-msg-text"
                  {...(godText && isFolded ? { "aria-hidden": true, inert: true } : msgCite)}
                >
                  {!godText && isFolded ? (
                    <p className="gchat-fold-preview">{fold.preview}</p>
                  ) : (
                    <MessageBlocks
                      text={m.text}
                      names={names}
                      allowBrackets={god}
                      output={output}
                      canMark={!!onMark}
                      projectId={m.project}
                      projects={projects as Project[]}
                      quests={quests as Quest[]}
                      guest={guest}
                      compactQuests={compactQuests}
                    />
                  )}
                </div>
              </div>
              {canToggle && (
                <button
                  type="button"
                  className="gchat-fold-btn"
                  aria-expanded={!isFolded}
                  onClick={e => {
                    const next = isFolded
                    feel(next ? "open" : "close", { el: e.currentTarget })
                    toggleExpanded(next)
                  }}
                >
                  {isFolded ? (
                    <>
                      <Glyph name="down" size={13} />
                      <span>Show full message</span>
                      {fold.extraWords > 0 && <span className="gchat-fold-more">+{fold.extraWords} words</span>}
                    </>
                  ) : (
                    <span>Fold message</span>
                  )}
                </button>
              )}
            </>
          ) : null}
          {!scopedAsk && m.media?.map(id => <Attachment key={id} id={id} media={media.find(x => x.id === id)} messageText={m.text} onMark={onMark} />)}
        </div>
      )}
      {!!m.went?.length && <WentLine went={m.went} />}
      {god && !guest && !archived && !!m.wishes?.length && chat && target && (
        <FirstWishes wishes={m.wishes} chat={chat} target={target} person={meId} sentTexts={sentWishes} />
      )}
      {mine && (
        <p className="gchat-msg-meta">
          {answer && <ConversationAnswerMeta answer={answer} />}
          <time className="gchat-msg-time" dateTime={answerDateTime}>{clock(m.at)}</time>
          {m.habit && <Tag tone="calm" size="sm" shape="none">Routine</Tag>}
          <MessageOutcome m={m} projects={projects} quests={quests} guest={guest} reading={reading} mine={mine} hideAnswered={!!answer} />
        </p>
      )}
      {!mine && !god && hasMetaOutcome && (
        <p className="gchat-msg-meta">
          {m.habit && <Tag tone="calm" size="sm" shape="none">Routine</Tag>}
          <MessageOutcome m={m} projects={projects} quests={quests} guest={guest} reading={reading} mine={mine} hideAnswered={!!answer} />
        </p>
      )}
      {god && ((notice ? (!guest && !!linkedQuest) : (!agentQuestion && !!quest)) || (!guest && inside && m.turn && m.project)) && (
        <p className="gchat-msg-meta">
          {notice ? (
            !guest && linkedQuest && <NoticeQuestLink quest={linkedQuest} />
          ) : (
            !agentQuestion && quest && (
              <a className="gchat-sign" href={guest ? undefined : `#${questPath(quest)}`}>
                <span>{guest ? quest.title : `Quest ${quest.n}: ${quest.title}`}</span>
              </a>
            )
          )}
          {!guest && inside && m.turn && m.project && (
            <a className="agent-open quiet-open gchat-agent-link" href={godTurnHref(m.project, m.turn)}>Open</a>
          )}
        </p>
      )}
      {god && !guest && <SavedLine saved={m.saved} />}
    </div>
  )
})

const LazyAdminPanel = quiet(async () => (await import("./admin.tsx")).AdminPanel)

export function Chat({ project, focus }: { project?: Project; focus?: string }) {
  const me = useMe()
  const showAdmin = !!project && !!me && me.role !== "guest"
  return (
    <>
      {showAdmin && <LazyAdminPanel workspaceId={project.id} workspaceName={project.name} actorId={me.id} guest={false} />}
      <ChatView project={project} focus={focus} MessageComponent={Message} />
    </>
  )
}
