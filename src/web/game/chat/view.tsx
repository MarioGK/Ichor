/**
 * Drop-in Chat coordinator component using granular Zustand selectors,
 * React 19 `useTransition`, and modular hooks under `./use-chat-*.ts`.
 */
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type ComponentType,
} from "react"
import { snippet as replySnippet } from "../../../reply.ts"
import type { Project } from "../../../types.ts"
import { citeCurrentSelection, clearActiveHighlight, pinCiteSelection, useRegisterChatScope } from "../../cite.tsx"
import { attachMarked } from "../../composer.tsx"
import { hasInbox } from "../../decisions.ts"
import { FreshHeadActions } from "../../fresh.tsx"
import {
  order,
  useAllTasks,
  useConnectionState,
  useHere,
  useLiveSlice,
  useMe,
  useMessages,
  useProjects,
  useQuests,
  useUsers,
  type State,
} from "../../live.ts"
import { useWithMine } from "../../mine.ts"
import type { Target } from "../../outbox.ts"
import { CopyNotice, HoldBar, JumpNotice } from "../../reply.tsx"
import { firstNew } from "../../seen.ts"
import { go, mark, useRoute } from "../../ui.tsx"
import { SigilFrame, TipAnnouncer, useKeys } from "../kit.tsx"
import { PlanShortcuts } from "../plan-shortcuts.tsx"
import { emitJump, useJumpSeq } from "../search-state.ts"
import { renderChatEntry, Speaking } from "./entry.tsx"
import { GodCaptionView } from "./god-caption.tsx"
import { GodHead, type GodHeadMember } from "./head.tsx"
import { OffscreenNeedsBar } from "./needs-bar.tsx"
import { ChatRequests, openQuestionIds } from "./requests.tsx"
import { Scroll } from "./scroll.tsx"
import { Working } from "./status-lines.tsx"
import { ownerIds, StreamRows, type ChatStreamEntry } from "./stream.tsx"
import { turnOf, type JumpTarget, type MessageComponentProps } from "./types.ts"
import { useChatActions } from "./use-chat-actions.ts"
import { useChatJump } from "./use-chat-jump.ts"
import { useChatStreamData } from "./use-chat-stream.ts"
import { useUnreadShortcut } from "./use-unread-shortcut.ts"
import { useOpeningRows } from "./use-opening-rows.ts"
import { useChatVisit } from "./use-chat-visit.ts"

export function ChatView({
  project,
  focus,
  MessageComponent,
}: {
  project?: Project
  focus?: string
  MessageComponent: ComponentType<MessageComponentProps>
}) {
  const projectId = project!.id
  const me = useMe()
  const liveState = useConnectionState()
  const allUsers = useUsers()
  const allProjects = useProjects()
  const allQuests = useQuests()
  const rawMessages = useMessages()
  const allTasks = useAllTasks()
  const here = useHere(projectId)
  const slice = useLiveSlice(s => ({
    hellos: s.hellos,
    wrong: s.wrong,
    speech: s.speech,
    media: s.media,
    todo: s.todo,
    routine: s.routine,
    leader: s.leader,
    settings: s.settings,
    first: s.first[projectId],
    historyStart: s.historyStart?.[projectId],
  }))
  const route = useRoute()
  const jumpSeq = useJumpSeq()
  const [, startTransition] = useTransition()
  const guest = me?.role === "guest"

  const [showBefore, setShowBefore] = useState(false)
  const [revealedQuests, setRevealedQuests] = useState<ReadonlySet<string>>(() => new Set())
  const nextJumpSeq = useRef(focus ? 1 : 0)
  const [prevUrl, setPrevUrl] = useState({ focus, jumpSeq })
  const [activeJump, setActiveJump] = useState<JumpTarget | undefined>(() =>
    focus ? { key: focus, seq: 1, source: "url", messageId: focus } : undefined,
  )
  const [answeredSeq, setAnsweredSeq] = useState(0)
  const [placingUnread, setPlacingUnread] = useState(false)

  const scrollRef = useRef<HTMLDivElement>(null)
  const streamInnerRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef(new Map<string, HTMLDivElement>())
  const activeJumpRef = useRef(activeJump)
  const jumpHoldRef = useRef(Boolean(focus))
  const lastJumpSeqForHold = useRef(focus ? 1 : 0)
  const typed = useRef(0)

  const archived = !!project?.archived
  const gods = project ? [project] : []
  const owners = ownerIds(me, allUsers)
  const memberIds = project?.members?.length
    ? [[...allUsers].find(u => u.role === "owner" && (u.id === me?.id || here?.users.includes(u.id)))?.id ?? "owner", ...project.members]
    : []
  const freshLines = useMemo(
    () => [...(project?.fresh ?? [])].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)),
    [project?.fresh],
  )
  const latestFresh = freshLines.at(-1)
  const latestFreshId = latestFresh?.id ?? ""

  const [divider, setDivider] = useState(latestFreshId)
  const previousJump = useRef<JumpTarget | undefined>(undefined)
  const resetDividerRef = useRef(false)
  if (divider !== latestFreshId) {
    setDivider(latestFreshId)
    setPrevUrl({ focus, jumpSeq })
    setShowBefore(false)
    setActiveJump(undefined)
    setRevealedQuests(new Set())
    setAnsweredSeq(0)
    jumpHoldRef.current = false
    resetDividerRef.current = true
  } else if (focus !== prevUrl.focus || jumpSeq !== prevUrl.jumpSeq) {
    setPrevUrl({ focus, jumpSeq })
    if (focus) {
      const seq = ++nextJumpSeq.current
      setActiveJump({ key: focus, seq, source: "url", messageId: focus })
    } else {
      setActiveJump(prev => (prev?.source === "url" ? undefined : prev))
    }
  }
  activeJumpRef.current = activeJump
  if (activeJump && activeJump.seq !== lastJumpSeqForHold.current) {
    lastJumpSeqForHold.current = activeJump.seq
    jumpHoldRef.current = true
  }

  const mineInput = useMemo(() => ({ me, state: liveState, message: rawMessages }) as State, [me, liveState, rawMessages])
  const shownMessages = useWithMine(mineInput)

  const chat = project!.id
  const chatKey = `w:${project!.id}`
  const scopeKey = projectId
  const title = project!.name

  const data = useChatStreamData({
    shownMessages,
    allQuests,
    allProjects,
    allTasks,
    allUsers,
    allLeaders: slice.leader,
    allRoutines: slice.routine,
    allSettings: slice.settings,
    me,
    project: project!,
    projectId,
    projectFirst: slice.first,
    projectHistoryStart: slice.historyStart,
    freshLines,
    archived,
    showBefore,
    activeJump,
    answeredSeq,
    guest,
    owners,
    revealedQuests,
  })

  const [decisionSeq, setDecisionSeq] = useState<number>()
  if (data.decisionJump && activeJump && decisionSeq !== activeJump.seq) setDecisionSeq(activeJump.seq)
  if (!data.decisionJump && !showBefore && activeJump && activeJump.seq === decisionSeq) setActiveJump(undefined)

  const nameOf = (id?: string) => allUsers.find(u => u.id === id)?.name
  const named = useMemo(() => memberIds.flatMap(id => allUsers.find(u => u.id === id)?.name ?? []), [project?.members, allUsers, here])
  const names = named.filter(n => n !== me?.name)
  const thinking = gods.flatMap(p => { const run = turnOf(p); return run ? [{ project: p, run }] : [] })
  const typing = (here?.typing ?? []).filter(id => id !== me?.id).map(id => nameOf(id) ?? "Somebody")
  const target = useCallback((): Target => ({ project: project!.id }), [project?.id])
  const markOnDraft = useCallback((file: File) => attachMarked(chat, { project: project!.id }, file), [chat, project?.id])
  const sentWishes = useMemo(() => {
    if (guest || archived) return undefined
    const s = new Set<string>()
    for (const m of data.messages) if (m.from === "you" && !m.todo && !m.todos?.length && m.text) s.add(m.text.trim())
    return s
  }, [guest, archived, data.messages])
  const people: GodHeadMember[] = useMemo(
    () => memberIds.map(id => ({ id, name: nameOf(id) ?? "Somebody", here: here?.users.includes(id), isMe: id === me?.id || !!owners?.has(id) })),
    [memberIds, here?.users, me?.id, allUsers],
  )

  useRegisterChatScope(chat, archived)

  const actions = useChatActions({
    chat, chatKey, archived, guest, scrollRef, streamInnerRef, itemRefs,
    itemEntries: data.itemEntries, users: allUsers, projects: allProjects,
    media: slice.media, todos: slice.todo, meId: me?.id,
    projectById: data.projectById, tasksByQuest: data.tasksByQuest, titleOfByProject: data.titleOfByProject,
  })

  const streamHasTarget = !!activeJump && data.stream.some(it =>
    it.key === activeJump.key
    || (it.kind === "quest" && !!activeJump.messageId && it.history.some(h => h.id === activeJump.messageId)),
  )

  const jump = useChatJump({
    projectId, scopeKey, liveState, projectFirst: slice.first, historyBefore: data.historyBefore,
    messages: data.messages, quests: data.quests, streamHasTarget, activeJump, setActiveJump,
    nextJumpSeq, activeJumpRef, answeredSeq, setAnsweredSeq, setRevealedQuests,
    streamInnerRef, itemRefs, setRovingKey: actions.setRovingKey, clearHold: actions.clearHold,
  })

  const rows = useOpeningRows(data.stream, !!activeJump || showBefore)
  const visit = useChatVisit({
    renderedCount: rows.length,
    scrollRef, itemRefs, chatKey, scopeKey, projectId, guest, archived, route, liveState,
    liveHellos: slice.hellos, me, users: allUsers, activeJump, seenEntries: data.seenEntries,
    full: data.full, historyBefore: data.historyBefore, latestFresh,
    placingUnread, setPlacingUnread, cut: data.cut, newestAt: data.newestAt, newestNonOwnAt: data.newestNonOwnAt, jumpHoldRef,
  })

  const activeRovingKey = actions.rovingKey && data.itemEntries.some(it => it.key === actions.rovingKey)
    ? actions.rovingKey
    : data.itemEntries.at(-1)?.key

  const committedDivider = useRef(latestFreshId)
  useLayoutEffect(() => {
    if (committedDivider.current !== latestFreshId || resetDividerRef.current) {
      committedDivider.current = latestFreshId
      resetDividerRef.current = false
      actions.setRovingKey(undefined)
      jump.setFlashed(undefined)
      jump.setJumpFeedback(undefined)
      previousJump.current?.citeReq?.resolve("gone")
      jump.cancelInFlight()
      actions.clearHold()
      clearActiveHighlight()
      jump.clearJumpTimers()
    }
    previousJump.current = activeJump
  }, [latestFreshId, activeJump, jump, actions])

  const jumpGold = useCallback((item: { route?: string; targetId: string; targetType: "msg" | "quest" }) => {
    if (item.route) {
      go(item.route)
      emitJump()
      return
    }
    jump.jumpGold(item as Parameters<typeof jump.jumpGold>[0])
  }, [jump])

  useKeys([
    { key: "g", label: "Jump to next item needing you", group: "Chat", run: () => { if (!data.gold.length) return false; jumpGold(data.gold[0]!) } },
    { key: "b", label: "Open quest board", group: "Chat", run: () => go(`w/${project!.id}/board`) },
  ], true)

  const askOlder = () => {
    for (const id of data.full) order("older", { project: id, before: data.historyBefore })
  }

  const questionIds = useMemo(() => openQuestionIds(data.gold), [data.gold])
  const openQuestion = useCallback((messageId: string) => {
    jump.jumpTo(messageId, "msg")
  }, [jump])
  const openPlanFirst = useCallback(() => {
    if (!project) return
    document.querySelector<HTMLButtonElement>(`.gchat .say [data-plan-open="${CSS.escape(project.id)}"]`)?.click()
  }, [project?.id])
  const openDecisions = useCallback(() => {
    if (data.gold.length) jumpGold(data.gold[0]!)
    else if (hasInbox(me, allProjects)) go("inbox")
    else if (project) go(`w/${project.id}/board`)
  }, [data.gold, jumpGold, me, allProjects, project?.id])

  const renderEntry = useCallback((it: ChatStreamEntry) => renderChatEntry({
    it, MessageComponent, itemRefs, activeRovingKey,
    heldKey: actions.heldKey, resetKey: latestFreshId,
    setRovingKey: actions.setRovingKey,
    entryInfo: actions.entryInfo, onItemKeyDown: actions.onItemKeyDown, startReply: actions.startReply,
    replyAskMessage: actions.replyAskMessage, doCopy: actions.doCopy,
    archived, visitLineKey: visit.visitLineKey, flashed: jump.flashed, activeJump, guest, owners,
    routines: slice.routine, todos: slice.todo, media: slice.media, wrong: slice.wrong,
    liveOpen: liveState === "open", allProjects, allQuests, allUsers, messages: data.messages,
    meId: me?.id, named, chat, target, sentWishes, onOpenReply: jump.onOpenReply, markOnDraft,
    projectById: data.projectById, titleOfByProject: data.titleOfByProject, usualByProject: data.usualByProject, tasksByQuest: data.tasksByQuest,
  }), [MessageComponent, actions.heldKey, actions.setRovingKey, actions.entryInfo, actions.onItemKeyDown, actions.startReply, actions.replyAskMessage, actions.doCopy, activeRovingKey, latestFreshId, archived, visit.visitLineKey, data.messages, data.projectById, data.titleOfByProject, data.usualByProject, data.tasksByQuest, jump.flashed, jump.onOpenReply, activeJump, guest, owners, slice.routine, slice.todo, slice.media, slice.wrong, allProjects, allQuests, allUsers, me?.id, named, chat, target, sentWishes, liveState, markOnDraft])

  const visitNew = useMemo(
    () => visit.unreadReady && !visit.unreadFailed
      ? firstNew(data.seenEntries, visit.countAfter, me, allUsers)
      : undefined,
    [data.seenEntries, visit.unreadReady, visit.unreadFailed, visit.countAfter, me, allUsers],
  )
  const unreadCount = visitNew?.count ?? 0
  const firstUnread = visitNew?.first
  const shortcut = useUnreadShortcut(visit.visitIdentity, visitNew, activeJump?.seq, scrollRef, itemRefs)
  const onJumpUnread = useMemo(() => {
    if (shortcut.dismissed) return undefined
    if (!firstUnread) return undefined
    if (firstUnread.quest) {
      const questId = firstUnread.quest.id
      return (viaKeyboard: boolean) => shortcut.start(jump.jumpTo(questId, "quest", viaKeyboard))
    }
    const msgId = firstUnread.key
    return (viaKeyboard: boolean) => shortcut.start(jump.jumpTo(msgId, "msg", viaKeyboard))
  }, [firstUnread, jump, shortcut])

  return (
    <main className="chatpane gchat">
      <GodHead
        project={project} gods={gods} members={people} quests={data.quests} tasks={allTasks}
        countsScope={data.chatScope} usualMap={project ? data.usualByProject.get(project.id) : undefined}
        thinking={thinking} guest={guest} archived={archived}
        onBack={() => go("menu")} onBoard={() => go(`w/${project!.id}/board`)}
        onPlan={!guest && !archived && project ? openPlanFirst : undefined}
        onDecisions={!guest ? openDecisions : undefined}
        onSettings={!guest ? () => go(`w/${project!.id}/setup`) : undefined}
        actions={<>
          <GodCaptionView projectId={projectId} workspace={title} />
          <FreshHeadActions project={project} guest={guest} archived={archived} openNotes={data.openNotes} />
        </>}
      />
      {!guest && !archived && (route.at === "home" || (route.id === projectId && route.view === "chat")) &&
        <PlanShortcuts route={route} project={projectId} onNew={openPlanFirst} />}
      <OffscreenNeedsBar scrollRef={scrollRef} items={data.gold} total={guest || archived ? 0 : data.chatScope.needsYou} onJump={jumpGold} />
      <Scroll
        key={project!.id} scrollRef={scrollRef} innerRef={streamInnerRef} chatKey={chatKey}
        divider={latestFreshId} count={rows.length} first={rows[0]?.key} last={rows.at(-1)?.key}
        focus={activeJump && (activeJump.source !== "cite" || jump.citeVerified) ? activeJump.key : undefined}
        focusSeq={activeJump?.seq ?? 0} onReached={(key, canPlace, placed) => {
          jump.onReached(key, canPlace, placed)
          shortcut.reached(key, canPlace)
        }}
        messages={data.messages} hellos={slice.hellos}
        recoverMessage={to => order("older", { project: projectId, before: data.historyBefore, to })}
        visible={visit.visible} visibilitySeq={visit.visibilitySeq} placingUnread={placingUnread}
        onResume={() => {
          if (!activeJump) return
          jump.cancelInFlight()
          jump.setJumpFeedback(undefined)
          activeJump.citeReq?.resolve("gone")
          setActiveJump(undefined)
        }}
        unreadCount={unreadCount}
        onJumpUnread={onJumpUnread}
        unreadFailed={visit.unreadFailed}
        onRetryUnread={visit.retryUnread}
        onUserScroll={visit.onUserScroll}
        onToEnd={visit.onToEnd}
        hasItems={data.itemEntries.length > 0} hasNewLine={Boolean(visit.visitLineKey)} touchCite={Boolean(actions.touchCiteSel)}
        overlay={
          <>
            {actions.showHoldBar && (
              <HoldBar
                who={(actions.touchCiteSel?.source.message ? actions.touchLabel : actions.heldInfo?.who) ?? actions.touchLabel ?? "Selected passage"}
                preview={actions.touchCiteSel ? replySnippet(actions.touchCiteSel.text, 80) : actions.heldInfo?.preview}
                canCite={Boolean(actions.touchCiteSel)}
                citeLabel={actions.touchLabel ? `Cite selected passage from ${actions.touchLabel}` : "Cite selected passage"}
                onCitePointerDown={() => pinCiteSelection()}
                onCite={() => { citeCurrentSelection({ targetChat: chat, openComment: false, mode: "touch" }); actions.clearHold() }}
                canReply={!archived && Boolean(actions.barEntry)} canCopy={Boolean(actions.barEntry)}
                replyLabel={actions.heldInfo?.replyLabel ?? "Reply"} copyLabel={actions.heldInfo?.copyLabel ?? "Copy"}
                onReply={() => { if (actions.barEntry) actions.startReply(actions.barEntry) }}
                onCopy={() => { if (actions.barEntry) void actions.doCopy(actions.barEntry) }}
              />
            )}
            <JumpNotice feedback={jump.jumpFeedback} />
            <CopyNotice feedback={actions.copyFeedback} />
          </>
        }
        older={
          data.hiddenBefore
            ? () => { startTransition(() => setShowBefore(true)); if (!data.localBefore) askOlder() }
            : data.full.length ? askOlder : undefined
        }
      >
        {!data.stream.length && (
          <div className="gchat-hello">
            <SigilFrame src={mark} kind="workspace" tone="run" size={56} />
            <h2>{title}</h2>
            <p>{memberIds.length ? "Everybody who shares this God writes here. Say what you need, and I make quests of it." : "I am the God of this workspace. Tell me what you need, and I make quests of it."}</p>
          </div>
        )}
        <StreamRows entries={rows} renderEntry={renderEntry} />
        <Speaking project={project?.id} users={allUsers} projects={allProjects} meId={me?.id} MessageComponent={MessageComponent} />
        <Working thinking={thinking} typing={typing} guest={guest} />
      </Scroll>
      <ChatRequests
        project={project!}
        projects={allProjects}
        messages={data.messages}
        quests={data.quests}
        questionIds={questionIds}
        person={me?.id}
        guest={guest}
        owners={owners}
        archived={archived}
        open={liveState === "open"}
        names={names}
        speech={slice.speech}
        target={target}
        onTyping={memberIds.length ? () => { if (Date.now() - typed.current > 2000 && liveState === "open") { typed.current = Date.now(); order("typing", { project: project!.id }) } } : undefined}
        onOpenQuestion={openQuestion}
      />
      <TipAnnouncer />
    </main>
  )
}
