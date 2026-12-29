/**
 * Direct owner Chat with the God about a single quest.
 * Lives inside the lazy quest chunk; reuses Message, Composer, Outbox, Scroll, live store and saying.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import { openNeeds } from "../../needs.ts"
import { draftReplyForMessage } from "../reply.tsx"
import { CHAT_PAGE } from "../../chat-history.ts"
import type { Media, Message as MessageDoc, Project, Quest, Task, User } from "../../types.ts"
import { attachMarked, Composer, focusComposer, Outbox, setReply } from "../composer.tsx"
import { order, useConnectionState, useLiveSlice, useMe, useMessages, useProjects, useQuests, useUsers, type State } from "../live.ts"
import { useWithMine } from "../mine.ts"
import { questChatKey, type Target } from "../outbox.ts"
import { EtaLine } from "../now.tsx"
import { questHref, type PlaceScope } from "../places.ts"
import { useSaying, type Said } from "../saying.ts"
import { mark } from "../ui.tsx"
import { Message } from "./chat.tsx"
import { Scroll } from "./chat/scroll.tsx"
import { buildWounds } from "./fight.tsx"
import { Button, Glyph, Plate, SigilFrame, Tag } from "./kit.tsx"
import { QuestFindings } from "./quest-summary.tsx"
import { angelWords, normProse } from "./quest/helpers.ts"
import type { QuestGlance, Tone } from "./types.ts"
import type { QuestEta } from "../../status.ts"
import questChatCss from "./quest-chat.css" with { type: "text" }

const EMPTY_MEDIA: Media[] = []
const EMPTY_PROJECTS: Project[] = []
const EMPTY_QUESTS: Quest[] = []
const EMPTY_TASKS: Task[] = []
const EMPTY_USERS: User[] = []

export { questChatKey }

/** Hash href for a quest's direct God chat. */
export function questChatHref(scope: PlaceScope, questId: string): string {
  return `${questHref(scope, questId)}/chat`
}

/** Filters messages strictly by both workspace project and questChat id, sorted chronologically. */
export function filterQuestChatMessages(
  messages: readonly MessageDoc[],
  projectId: string,
  questId: string,
): MessageDoc[] {
  return messages
    .filter(m => m.project === projectId && m.questChat === questId)
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
}

/** Builds the WebSocket/outbox target for a quest's God chat. */
export function questChatTarget(projectId: string, questId: string): Target {
  return { project: projectId, questChat: questId }
}

/** History tracking key used by live.ts for quest-chat pagination (distinct from workspace chat). */
export function questChatHistoryKey(projectId: string, questId: string): string {
  return `${projectId}\0${questId}`
}

export type QuestChatViewProps = {
  q: Quest
  project?: Project
  tasks?: readonly Task[]
  messages: readonly MessageDoc[]
  speaking?: readonly Said[]
  users?: readonly User[]
  projects?: readonly Project[]
  quests?: readonly Quest[]
  media?: readonly Media[]
  meId?: string
  person?: string
  glance: QuestGlance
  effectiveTone: Tone
  questEta?: QuestEta
  locked?: boolean
  speech?: boolean
  open?: boolean
  wrong?: string
  narrow?: boolean
  hasOlder?: boolean
  focus?: string
  jumpSeq?: number
  onLoadOlder?: () => void
  onBackToQuest: () => void
  onRestore?: () => void
  onAnswerQuestion?: (questId: string, questionId: string, text: string) => boolean
}

export function QuestChatView({
  q,
  project,
  tasks = EMPTY_TASKS,
  messages,
  speaking = [],
  users = EMPTY_USERS,
  projects = EMPTY_PROJECTS,
  quests = EMPTY_QUESTS,
  media = EMPTY_MEDIA,
  meId,
  person,
  glance,
  effectiveTone,
  questEta,
  locked = false,
  speech = false,
  open = true,
  wrong,
  narrow = false,
  hasOlder = false,
  focus,
  jumpSeq = 0,
  onLoadOlder,
  onBackToQuest,
  onRestore,
  onAnswerQuestion,
}: QuestChatViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const summaryId = useId()
  const [summaryOpen, setSummaryOpen] = useState(() => !narrow)
  const [flashed, setFlashed] = useState<string>()
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const nextFocusSeq = useRef(focus ? 1 : 0)
  const [prevFocus, setPrevFocus] = useState({ focus, jumpSeq })
  const [focusSeq, setFocusSeq] = useState(() => (focus ? 1 : 0))
  if (focus !== prevFocus.focus || jumpSeq !== prevFocus.jumpSeq) {
    setPrevFocus({ focus, jumpSeq })
    setFocusSeq(focus ? ++nextFocusSeq.current : 0)
  }
  useEffect(() => () => clearTimeout(flashTimer.current), [])
  const onReachedFocus = useCallback((id: string) => {
    clearTimeout(flashTimer.current)
    setFlashed(id)
    flashTimer.current = setTimeout(() => setFlashed(prev => (prev === id ? undefined : prev)), 2500)
  }, [])
  const chat = questChatKey(person ?? meId ?? "", q.project, q.id)
  const target = useCallback((): Target => questChatTarget(q.project, q.id), [q.project, q.id])
  const markOnDraft = useCallback(
    (file: File) => attachMarked(chat, questChatTarget(q.project, q.id), file),
    [chat, q.project, q.id],
  )
  const scoped = useMemo(() => filterQuestChatMessages(messages, q.project, q.id), [messages, q.project, q.id])
  const openAsks = useMemo(() => new Set(openNeeds({
    projects: project ? [project] : projects, users, quests: [], messages: scoped,
  }).filter(n => n.kind === "question").map(n => n.message)), [project, projects, users, scoped])
  const replyToAsk = useCallback((m: MessageDoc) => {
    setReply(chat, draftReplyForMessage(m, { users, projects, media, meId }))
    focusComposer(chat)
  }, [chat, users, projects, media, meId])
  const scopedSpeaking = useMemo(
    () => speaking.filter(s => s.project === q.project && s.questChat === q.id),
    [speaking, q.project, q.id],
  )
  const wounds = useMemo(() => buildWounds(q, [...tasks]), [q, tasks])
  const summaryText = q.built?.trim() || (glance.gets && normProse(angelWords(glance.gets)) !== normProse(q.title) ? angelWords(glance.gets) : q.goal?.trim() || "")
  const whyText = glance.why ? angelWords(glance.why) : undefined
  const scopeName = project?.name ?? ""
  const allProjects = projects.length ? projects : project ? [project] : EMPTY_PROJECTS
  const allQuests = quests.length ? quests : [q]

  return (
    <main className="gq-chat-page" data-quest-chat={q.id} data-project={q.project} data-chat-key={chat}>
      <style>{questChatCss}</style>
      <header className="gq-chat-head">
        <Button
          kind="quiet"
          size="sm"
          className="gq-chat-btn"
          icon={<Glyph name="back" size={14} />}
          aria-label="Back to quest"
          onClick={onBackToQuest}
        >
          Quest
        </Button>
        <div className="gq-chat-head-titles">
          <div className="gq-chat-head-meta">
            <span className="gk-num">#{q.n}</span>
            {scopeName && <span>{scopeName}</span>}
            <Tag tone={effectiveTone} size="sm" pulse={effectiveTone === "run"} shape={effectiveTone === "bad" ? "repair" : effectiveTone === "you" ? "bolt" : "dot"}>
              {angelWords(glance.state)}
            </Tag>
          </div>
          <h1 ref={headingRef} tabIndex={-1} className="gq-chat-title">Chat · {q.title}</h1>
        </div>
        <div className="gq-chat-head-actions">
          <Button
            kind={summaryOpen ? "main" : "quiet"}
            size="sm"
            className="gq-chat-summary-toggle"
            aria-expanded={summaryOpen}
            aria-controls={summaryId}
            onClick={() => setSummaryOpen(v => !v)}
          >
            Summary
          </Button>
        </div>
      </header>

      <div className="gq-chat-body" data-summary-open={summaryOpen ? "true" : "false"}>
        <aside id={summaryId} className="gq-chat-summary" aria-label="Quest summary" hidden={!summaryOpen}>
          <div className="gq-chat-summary-top">
            <Tag tone={effectiveTone} size="sm" shape={effectiveTone === "bad" ? "repair" : effectiveTone === "you" ? "bolt" : "dot"}>
              {angelWords(glance.state)}
            </Tag>
            {questEta && <EtaLine eta={questEta} />}
          </div>
          <h2 className="gq-chat-summary-heading">#{q.n} {q.title}</h2>
          {summaryText && <p className="gq-chat-summary-gets">{summaryText}</p>}
          {whyText && (!summaryText || normProse(whyText) !== normProse(summaryText)) && (
            <p className="gq-chat-summary-why">{whyText}</p>
          )}
          {glance.you?.text && (
            <p className="gq-chat-summary-you">{angelWords(glance.you.text)}</p>
          )}
          <QuestFindings quest={q} wounds={wounds} />
          <p className="gq-chat-summary-note">
            Discussion here stays about this quest. Ask to brainstorm freely; explicit requests update this quest when possible.
          </p>
        </aside>

        <section className="gq-chat-pane" aria-label={`Chat about quest ${q.n}`}>
          <Scroll
            key={chat}
            scrollRef={scrollRef}
            chatKey={chat}
            divider=""
            count={scoped.length + scopedSpeaking.length}
            first={scoped[0]?.id}
            last={scopedSpeaking.at(-1)?.key ?? scoped.at(-1)?.id}
            focus={focus}
            focusSeq={focusSeq}
            onReached={onReachedFocus}
            hasItems={scoped.length > 0 || scopedSpeaking.length > 0}
            older={hasOlder ? onLoadOlder : undefined}
          >
            {!scoped.length && !scopedSpeaking.length && (
              <div className="gq-chat-empty">
                <SigilFrame src={mark} kind="workspace" tone={effectiveTone} size={48} />
                <h2>Ask about quest #{q.n}</h2>
                <p>Explore alternatives, ask questions, or plan changes with the God. Brainstorming alone does not start or change work.</p>
              </div>
            )}
            {scoped.map((m, i) => {
              const prev = scoped[i - 1]
              const follows = !!prev && prev.from === m.from && prev.by === m.by && m.at - prev.at < 5 * 60_000
              return (
                <div key={m.id} className={`gchat-item gchat-item-msg${m.from === "you" ? " gchat-item-me" : ""}${follows ? " gchat-item-follows" : ""}`} data-item={m.id} data-msg={m.id} data-flash={flashed === m.id ? "true" : undefined}>
                  <Message
                    m={m}
                    users={users}
                    projects={allProjects}
                    quests={allQuests}
                    media={media}
                    messages={scoped}
                    meId={meId}
                    follows={follows}
                    archived={locked}
                    chat={chat}
                    target={target}
                    connected={open}
                    wrong={wrong}
                    focused={flashed === m.id || focus === m.id}
                    needsAnswer={!locked && openAsks.has(m.id)}
                    onReplyAsk={replyToAsk}
                    onAnswerQuestion={onAnswerQuestion}
                    onMark={locked ? undefined : markOnDraft}
                  />
                </div>
              )
            })}
            {scopedSpeaking.map(s => (
              <div key={s.key} className="gchat-item gchat-item-msg gchat-speaking" aria-live="off" aria-busy="true">
                <Message
                  m={{ id: s.key, project: s.project, questChat: s.questChat, from: "god", text: s.text, at: s.at }}
                  users={users}
                  projects={allProjects}
                  quests={allQuests}
                  media={EMPTY_MEDIA}
                  messages={scoped}
                  meId={meId}
                  guest
                  defaultExpanded
                />
              </div>
            ))}
          </Scroll>

          {locked ? (
            <>
              <Outbox chat={chat} open={open} />
              <Plate tone="wait" cut="sm" className="gq-chat-archived" role="status">
                <p>This workspace is archived. Nothing runs.</p>
                <Button kind="main" size="sm" onClick={onRestore ?? (() => order("project", { id: q.project, archived: false }))}>
                  Bring it back
                </Button>
              </Plate>
            </>
          ) : (
            <Composer
              key={chat}
              chat={chat}
              target={target}
              names={[]}
              speech={speech}
              open={open}
              placeholder={`Ask about quest #${q.n}…`}
            />
          )}
        </section>
      </div>
    </main>
  )
}

/** Connected QuestChat bound to the live store, optimistic outbox sends, scoped streaming, and older history. */
export function QuestChat({
  q,
  project,
  tasks,
  glance,
  effectiveTone,
  questEta,
  locked,
  narrow,
  focus,
  jumpSeq,
  onBackToQuest,
}: {
  q: Quest
  project?: Project
  tasks: readonly Task[]
  glance: QuestGlance
  effectiveTone: Tone
  questEta?: QuestEta
  locked?: boolean
  narrow?: boolean
  focus?: string
  jumpSeq?: number
  onBackToQuest: () => void
}) {
  const me = useMe()
  const connState = useConnectionState()
  const rawMessages = useMessages()
  const users = useUsers()
  const projects = useProjects()
  const quests = useQuests()
  const historyKey = questChatHistoryKey(q.project, q.id)
  const slice = useLiveSlice(s => ({
    media: s.media,
    speech: s.speech,
    wrong: s.wrong,
    first: s.first[historyKey],
    start: s.historyStart?.[historyKey],
  }))
  const mineInput = useMemo(() => ({ me, state: connState, message: rawMessages }) as State, [me, connState, rawMessages])
  const shownMessages = useWithMine(mineInput)
  // The workspace preview can contain zero rows for this quest, or just an old pending note.
  useEffect(() => {
    if (connState === "open" && me?.role === "owner" && !slice.first && slice.start === undefined) {
      order("older", { project: q.project, questChat: q.id, before: Number.MAX_SAFE_INTEGER })
    }
  }, [connState, me?.role, q.project, q.id, slice.first, slice.start])
  const scoped = useMemo(() => filterQuestChatMessages(rawMessages, q.project, q.id), [rawMessages, q.project, q.id])
  const fetchedFocusRef = useRef("")
  useEffect(() => {
    if (!focus || connState !== "open" || me?.role !== "owner" || slice.first) return
    if (scoped.some(m => m.id === focus)) return
    const key = `${q.project}:${q.id}:${focus}`
    if (fetchedFocusRef.current === key) return
    fetchedFocusRef.current = key
    order("older", { project: q.project, questChat: q.id, before: slice.start ?? Number.MAX_SAFE_INTEGER, to: focus })
  }, [focus, connState, me?.role, slice.first, slice.start, q.project, q.id, scoped])
  const speaking = useSaying()
  const hasOlder = !slice.first && slice.start !== undefined && scoped.length >= CHAT_PAGE
  const onLoadOlder = useCallback(() => {
    order("older", { project: q.project, questChat: q.id, before: slice.start })
  }, [q.project, q.id, slice.start])
  const onAnswerQuestion = useCallback(
    (questId: string, questionId: string, text: string) => order("answer", { quest: questId, question: questionId, text }),
    [],
  )

  return (
    <QuestChatView
      q={q}
      project={project}
      tasks={tasks}
      messages={shownMessages}
      speaking={speaking}
      users={users}
      projects={projects}
      quests={quests}
      media={slice.media}
      meId={me?.id}
      person={me?.id}
      glance={glance}
      effectiveTone={effectiveTone}
      questEta={questEta}
      locked={locked}
      speech={slice.speech}
      open={connState === "open"}
      wrong={slice.wrong}
      narrow={narrow}
      hasOlder={hasOlder}
      focus={focus}
      jumpSeq={jumpSeq}
      onLoadOlder={onLoadOlder}
      onBackToQuest={onBackToQuest}
      onAnswerQuestion={onAnswerQuestion}
    />
  )
}
