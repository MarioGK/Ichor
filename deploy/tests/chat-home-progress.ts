/**
 * Focused model and rendering proof for chat home pending progress and retained actions.
 * Verifies every lifecycle stage, sender/workspace isolation, duplicate updates, reconnects,
 * workspace switches, retained drafts, single actionable question, and GodHead actions without Map.
 */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Message, Project, Quest } from "../../src/types.ts"
import type { ScopeCounts } from "../../src/web/counts.ts"
import { GodHead } from "../../src/web/game/chat/head.tsx"
import type { GoldItem } from "../../src/web/game/chat/stream.tsx"
import {
  attach,
  enqueue,
  hasVolatile,
  onClose,
  onGot,
  onHello,
  onRefused,
  removeQueued,
  useSendingId,
  type OutboxItem,
} from "../../src/web/outbox.ts"
import { NOW, project as baseProject, quests as baseQuests } from "../made-up.ts"

const person = "writer"
const otherPerson = "other-writer"
const wsA: Project = { ...baseProject, id: "ws-a", name: "Alpha", reading: [] }
const wsB: Project = { ...baseProject, id: "ws-b", name: "Beta", reading: [] }
const targetA = { project: wsA.id }
const targetB = { project: wsB.id }

function makeQuest(id: string, projId = wsA.id, notes?: string[]): Quest {
  return { ...baseQuests[0]!, id, project: projId, n: 1, title: `Quest ${id}`, notes }
}

function makeNote(over: Partial<Message> = {}): Message {
  return {
    id: "m-1",
    project: wsA.id,
    from: "you",
    by: person,
    text: "Ship the fix",
    at: NOW,
    note: "open",
    ...over,
  }
}

function makeQueued(over: Partial<OutboxItem> = {}): OutboxItem {
  return {
    id: "m-1",
    person,
    chat: wsA.id,
    target: targetA,
    text: "Ship the fix",
    at: NOW,
    ...over,
  }
}

function makeScope(needsYou: number, running = 0, waiting = 0): ScopeCounts {
  return {
    needsYou,
    forOwner: needsYou,
    running,
    waiting,
    agentsCount: 0,
    needs: [],
    otherNeeds: [],
    youQuests: [],
    runningQuests: [],
    waitingQuests: [],
    doneQuests: [],
    agents: [],
  }
}

// Exercise the same header on both revisions before loading the chat-only progress modules.
// The former header only displayed Map when its caller supplied the action.
const legacyActions = { onMap: () => {} }
const headHtml = renderToStaticMarkup(createElement(GodHead, {
  project: wsA,
  gods: [wsA],
  quests: [],
  countsScope: makeScope(2, 1, 0),
  thinking: [],
  onBack: () => {},
  onBoard: () => {},
  ...legacyActions,
  onPlan: () => {},
  onDecisions: () => {},
  onSettings: () => {},
  now: NOW,
}))
assert.doesNotMatch(headHtml, /gchat-map|>Map</, "Map button must be removed from GodHead")
assert.match(headHtml, /gchat-plan/)
assert.match(headHtml, /Plan first/)
assert.match(headHtml, /gchat-decisions/)
assert.match(headHtml, /Decisions/)
assert.match(headHtml, /data-you="true"/)
assert.match(headHtml, /gchat-board/)
assert.match(headHtml, /Quests/)

const { isActiveProgressStage, messageProgress } = await import("../../src/web/game/chat/message-progress.ts")
const { MessageProgressList } = await import("../../src/web/game/chat/message-progress.tsx")
const { ChatRequestsProgress, openQuestionIds } = await import("../../src/web/game/chat/requests.tsx")

function renderList(over: {
  project?: Project
  messages?: readonly Message[]
  quests?: readonly Quest[]
  outbox?: readonly OutboxItem[]
  questionIds?: readonly string[]
  sendingId?: string
  person?: string
  guest?: boolean
  open?: boolean
  showRecent?: boolean
  onOpenQuestion?: (id: string) => void
}) {
  return renderToStaticMarkup(createElement(ChatRequestsProgress, {
    project: over.project ?? wsA,
    projects: [wsA, wsB],
    messages: over.messages ?? [],
    quests: over.quests ?? [],
    outbox: over.outbox ?? [],
    questionIds: over.questionIds ?? [],
    sendingId: over.sendingId,
    person: "person" in over ? over.person : person,
    guest: over.guest ?? false,
    open: over.open ?? true,
    onEdit: () => {},
    onOpenQuestion: over.onOpenQuestion,
    showRecent: over.showRecent,
  }))
}

// ==========================================================================
// 1. Outbox reconnects and active sendingId isolation
// ==========================================================================
function SendingProbe() { return useSendingId() ?? null }
const currentSending = () => renderToStaticMarkup(createElement(SendingProbe))
const sent: string[] = []
attach(payload => { sent.push((payload as { id: string }).id); return true }, () => {})
onHello(person)
try {
  assert.ok(enqueue({ person, chat: wsA.id, target: () => targetA, text: "Reconnect note", files: [] }).ok)
  const id = sent[0]!
  assert.equal(currentSending(), id, "sendingId must match the message sent on the socket")

  onRefused(id, "busy", true)
  assert.equal(currentSending(), "", "temporary refusal clears sendingId")

  onHello(person)
  assert.equal(currentSending(), id, "reconnect for the same sender restores sendingId")

  onClose()
  assert.equal(currentSending(), "", "disconnect clears sendingId")

  onHello(otherPerson)
  assert.equal(currentSending(), "", "different signed-in person must not inherit sendingId")

  onHello(person)
  assert.equal(currentSending(), id, "switching back to sender restores sendingId")

  onRefused(id, "refused", false)
  assert.equal(currentSending(), "", "permanent refusal clears sendingId")
  assert.ok(hasVolatile(), "refused item remains visible for edit/delete")

  removeQueued(id)
  assert.equal(hasVolatile(), false)
  assert.equal(currentSending(), "")

  assert.ok(enqueue({ person, chat: wsA.id, target: () => targetA, text: "Next draft", files: [] }).ok)
  const nextId = sent.at(-1)!
  assert.equal(currentSending(), nextId)
  onGot(id)
  assert.equal(currentSending(), nextId, "stale ack for previous message must not clear current send")
  onGot(nextId)
  assert.equal(currentSending(), "", "matching ack clears sendingId")
} finally {
  onClose()
}

// ==========================================================================
// 2. Full lifecycle transitions, duplicates, terminal removal & privacy
// ==========================================================================
type ModelInput = Parameters<typeof messageProgress>[0]
const modelRows = (over: Partial<ModelInput>) => messageProgress({
  project: wsA,
  person,
  messages: [],
  quests: [],
  outbox: [],
  questionIds: [],
  ...over,
})

const queued = makeQueued({ id: "req-1", at: 1 })
const nextDraft = makeQueued({ id: "req-2", text: "Second unrelated draft", at: 2 })
assert.deepEqual(
  modelRows({ outbox: [queued] }).map(r => [r.id, r.stage]),
  [["req-1", "waiting"]],
)
assert.deepEqual(
  modelRows({ outbox: [queued], sendingId: "req-1" }).map(r => [r.id, r.stage]),
  [["req-1", "sending"]],
)

// Duplicate queued items deduplicate to one row.
assert.equal(modelRows({ outbox: [queued, queued], sendingId: "req-1" }).length, 1)

// Refused outbox stays failed without leaking transport details.
const refused = makeQueued({ id: "req-1", wrong: "internal token=secret1234" })
const refusedRow = modelRows({ outbox: [refused] })[0]!
assert.equal(refusedRow.stage, "failed")
assert.doesNotMatch(refusedRow.reason ?? "", /secret1234/)

// Confirmed open note overrides queued item with the same id.
const confirmedOpen = makeNote({ id: "req-1", text: "Ship the fix", at: 3, note: "open" })
const readingProject = { ...wsA, reading: ["req-1"] }
const overlap = modelRows({ project: readingProject, messages: [confirmedOpen, confirmedOpen], outbox: [refused], sendingId: "req-1" })
assert.equal(overlap.length, 1)
assert.equal(overlap[0]!.stage, "processing")
assert.equal(overlap[0]!.queued, undefined)

// Failed confirmed note can retry via FailedNoteRetry.
const failedConfirmed = makeNote({ id: "req-1", note: "open", state: "failed" })
assert.equal(modelRows({ messages: [failedConfirmed] })[0]!.stage, "failed")

// Clarification stage when reply is an open God question.
const godAsk: Message = { id: "god-q1", project: wsA.id, from: "god", text: "Which branch?", asks: true, at: 4 }
const noteAsking = makeNote({ id: "req-1", note: "done", became: { kind: "answer", replyId: godAsk.id } })
const goldAsk: GoldItem[] = [
  { id: `ask-${godAsk.id}`, kind: "ask", label: "Which branch?", detail: "Waiting", targetId: godAsk.id, targetType: "msg", message: godAsk },
  { id: `ask-${godAsk.id}-dup`, kind: "ask", label: "Which branch?", detail: "Waiting", targetId: godAsk.id, targetType: "msg", message: godAsk },
  { id: "q-other", kind: "quest", label: "#1 Quest", detail: "Plan", targetId: "q-1", targetType: "quest" },
]
const qIds = openQuestionIds(goldAsk)
assert.deepEqual(qIds, [godAsk.id], "openQuestionIds deduplicates and keeps only msg ask items")

const clarificationRow = modelRows({ messages: [noteAsking, godAsk], questionIds: qIds })[0]!
assert.equal(clarificationRow.stage, "clarification")
assert.equal(clarificationRow.reply?.id, godAsk.id)

// Once the question is no longer open, the stage becomes terminal "answered".
const answeredRow = modelRows({ messages: [noteAsking, godAsk], questionIds: [] })[0]!
assert.equal(answeredRow.stage, "answered")
assert.equal(isActiveProgressStage(answeredRow.stage), false)

// Other terminal outcomes (created, updated, matched, dropped) are non-active.
const createdQuest = makeQuest("q-1", wsA.id, ["req-1"])
assert.equal(modelRows({ messages: [confirmedOpen], quests: [createdQuest] })[0]!.stage, "created")
for (const [kind, stage] of [["steer", "updated"], ["same", "matched"], ["dropped", "dropped"]] as const) {
  const doneMsg = makeNote({ id: "req-1", note: "done", became: { kind, quest: createdQuest.id, why: "Already handled token=secret999" } })
  const row = modelRows({ messages: [doneMsg], quests: [createdQuest] })[0]!
  assert.equal(row.stage, stage)
  assert.equal(isActiveProgressStage(row.stage), false)
  if (kind === "dropped") assert.doesNotMatch(row.reason ?? "", /secret999/)
}

// Sender and workspace isolation.
assert.deepEqual(modelRows({ person: undefined, messages: [confirmedOpen], outbox: [queued] }), [])
assert.deepEqual(modelRows({ outbox: [makeQueued({ person: otherPerson }), makeQueued({ id: "ws-b-1", chat: wsB.id, target: targetB })] }), [])
for (const patch of [
  { by: undefined },
  { by: otherPerson },
  { project: wsB.id },
  { habit: "r-1" },
  { wake: { quest: "q-1", n: 1 } },
  { todo: { id: "t-1", why: "time" as const } },
  { other: wsB.id },
  { back: true },
  { hops: 1 },
]) {
  assert.deepEqual(modelRows({ messages: [makeNote(patch)] }), [])
}
for (const hiddenReply of [{ project: wsB.id }, { to: otherPerson }, { other: wsB.id }, { todoOnly: true }]) {
  const row = modelRows({ messages: [noteAsking, { ...godAsk, ...hiddenReply }], questionIds: qIds })[0]!
  assert.equal(row.stage, "answered")
  assert.equal(row.reply, undefined)
}

// ==========================================================================
// 3. Rendering: lifecycle, offline, single actionable question & completion
// ==========================================================================
const waitingHtml = renderList({ outbox: [queued], open: false })
assert.match(waitingHtml, /data-stage="waiting"/)
assert.match(waitingHtml, /Waiting for connection/)
assert.match(waitingHtml, /Offline/)

const sendingHtml = renderList({ outbox: [queued], sendingId: "req-1", open: true })
assert.match(sendingHtml, /data-stage="sending"/)
assert.match(sendingHtml, /Sending/)

const processingHtml = renderList({ project: readingProject, messages: [confirmedOpen] })
assert.match(processingHtml, /data-stage="processing"/)
assert.match(processingHtml, /Processing/)

// Clarification shows Answer action without rendering a duplicate question form.
const clarifyHtml = renderList({
  messages: [noteAsking, godAsk],
  questionIds: qIds,
  onOpenQuestion: () => {},
})
assert.match(clarifyHtml, /data-stage="clarification"/)
assert.match(clarifyHtml, /Needs answer/)
assert.match(clarifyHtml, />Answer</)
assert.doesNotMatch(clarifyHtml, /<form\b|<textarea\b|gask-text/, "progress list must not render a duplicate answer form")

// Completion removes the pending row without removing the next draft.
const completedHtml = renderList({
  messages: [noteAsking, godAsk],
  questionIds: [],
  outbox: [nextDraft],
})
assert.doesNotMatch(completedHtml, /data-message-id="req-1"/, "completed entry must disappear from the pending list")
assert.match(completedHtml, /data-message-id="req-2"/, "next draft must remain intact")
assert.match(completedHtml, /Second unrelated draft/)

// When nothing is pending and showRecent is false (default), list renders nothing.
const emptyAfterDone = renderList({ messages: [noteAsking, godAsk], questionIds: [] })
assert.equal(emptyAfterDone, "")

// Explicit showRecent=true keeps the Recent disclosure available for standalone callers.
const withRecent = renderList({ messages: [noteAsking, godAsk], questionIds: [], showRecent: true })
assert.match(withRecent, /Recent \(1\)/)
assert.match(withRecent, /data-message-id="req-1"/)

// Duplicate rows passed directly to MessageProgressList deduplicate cleanly.
const dupHtml = renderToStaticMarkup(createElement(MessageProgressList, {
  project: wsA,
  projects: [wsA, wsB],
  rows: [clarificationRow, clarificationRow],
  open: true,
  person,
  guest: false,
  onEdit: () => {},
  onOpenQuestion: () => {},
}))
assert.equal((dupHtml.match(/data-message-id="req-1"/g) ?? []).length, 1)

// Workspace switch isolates pending rows completely.
const wsAHtml = renderList({ project: wsA, outbox: [queued, makeQueued({ id: "beta-1", chat: wsB.id, target: targetB, text: "Beta only" })] })
const wsBHtml = renderList({ project: wsB, outbox: [queued, makeQueued({ id: "beta-1", chat: wsB.id, target: targetB, text: "Beta only" })] })
assert.match(wsAHtml, /data-message-id="req-1"/)
assert.doesNotMatch(wsAHtml, /data-message-id="beta-1"/)
assert.match(wsBHtml, /data-message-id="beta-1"/)
assert.doesNotMatch(wsBHtml, /data-message-id="req-1"/)

// ==========================================================================
// 4. Guest and archived GodHead actions
// ==========================================================================
const guestHeadHtml = renderToStaticMarkup(createElement(GodHead, {
  project: wsA,
  gods: [wsA],
  quests: [],
  countsScope: makeScope(2, 1, 0),
  thinking: [],
  guest: true,
  onBack: () => {},
  onBoard: () => {},
  onPlan: () => {},
  onDecisions: () => {},
  onSettings: () => {},
  now: NOW,
}))
assert.doesNotMatch(guestHeadHtml, /gchat-plan|gchat-decisions/, "Guests must not see Plan first or Decisions actions")

const archivedHeadHtml = renderToStaticMarkup(createElement(GodHead, {
  project: wsA,
  gods: [wsA],
  quests: [],
  countsScope: makeScope(0, 0, 0),
  thinking: [],
  archived: true,
  onBack: () => {},
  onBoard: () => {},
  onPlan: () => {},
  onDecisions: () => {},
  onSettings: () => {},
  now: NOW,
}))
assert.doesNotMatch(archivedHeadHtml, /gchat-plan/, "Archived workspace hides Plan first")
assert.match(archivedHeadHtml, /gchat-decisions/)

console.log("chat-home-progress: pending lifecycle, isolation, reconnects, completion, and head actions passed")
