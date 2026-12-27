/**
 * Focused checks for Quest Chat (src/web/game/quest-chat.tsx),
 * outbox/Target questChat retention, saying stream isolation,
 * owner-only Quest Page Chat entry, and draft/workspace separation.
 */
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Message, Project, Quest, Task, User } from "../../src/types.ts"
import { questGlance, QuestPageView, type QuestPageViewProps } from "../../src/web/game/quest.tsx"
import { attach, enqueue, onClose, onGot, onHello, useOutbox } from "../../src/web/outbox.ts"
import { endSaying, forgetSaying, replaces, sayingKeys, takePiece } from "../../src/web/saying.ts"
import { cleanTarget as cleanVoiceTarget } from "../../src/web/voice/take/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const NOW = 1_760_000_000_000
const projectA: Project = {
  id: "proj-a",
  name: "Atlas",
  url: "https://example.com/atlas.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: {
    god: "m/g",
    leader: "m/l",
    party: "m/p",
    judge: "m/j",
    helper: "m/h",
  },
}
const projectB: Project = { ...projectA, id: "proj-b", name: "Forge" }
const owner: User = { id: "u-owner", name: "Owner", email: "o@example.com", role: "owner", at: NOW - 10_000 }
const member: User = { id: "u-member", name: "Member", email: "m@example.com", role: "member", at: NOW - 10_000 }

const makeQuest = (id: string, n: number, state: Quest["state"], overrides: Partial<Quest> = {}): Quest => ({
  id,
  n,
  project: projectA.id,
  title: `Quest ${n} title`,
  goal: `Goal for quest ${n}`,
  words: [`Ask for quest ${n}`],
  state,
  round: 1,
  at: NOW - 60_000 * (20 - n),
  ...overrides,
})

const qOpen = makeQuest("q-open", 1, "working")
const qOther = makeQuest("q-other", 2, "working")
const qDelivered = makeQuest("q-done", 3, "delivered", { built: "Delivered cleanly.", ended: NOW - 1_000 })
const qAsking = makeQuest("q-ask", 4, "asking")
const qPush = makeQuest("q-push", 5, "push?")
const qStuck = makeQuest("q-stuck", 6, "stuck", { why: "Build failed." })
const qPaused = makeQuest("q-paused", 7, "paused", { before: "working" })
const qStopped = makeQuest("q-stopped", 8, "stopped", { why: "Stopped by owner." })
const qPosted = makeQuest("q-posted", 9, "posted")

// 1. QuestPageView renders direct owner Chat control across states, hidden for members and guests.
const baseProps = (q: Quest, overrides: Partial<QuestPageViewProps> = {}): QuestPageViewProps => ({
  q,
  tasks: [] as Task[],
  quests: [q],
  allTasks: [],
  messages: [],
  servers: [],
  project: projectA,
  leaders: [],
  users: [owner, member],
  media: [],
  me: owner,
  backTo: "#w/proj-a/board",
  backLabel: "Back to board",
  backShort: "Board",
  now: NOW,
  tell: () => true,
  ...overrides,
})

for (const q of [qPosted, qAsking, qOpen, qPush, qStuck, qPaused, qStopped, qDelivered]) {
  const html = renderToStaticMarkup(createElement(QuestPageView, baseProps(q)))
  need(html.includes("gq-chat-entry-btn"), `owner Chat control missing for state ${q.state}`)
  need(html.includes(">Chat<"), `Chat label missing for state ${q.state}`)
}

const memberHtml = renderToStaticMarkup(createElement(QuestPageView, baseProps({ ...qOpen, may: ["say"] }, { me: member })))
need(!memberHtml.includes("gq-chat-entry-btn"), "member must not see owner Quest Chat control")

const guestHtml = renderToStaticMarkup(createElement(QuestPageView, baseProps(qOpen, { guest: true, me: undefined })))
need(!guestHtml.includes("gq-chat-entry-btn"), "guest must not see owner Quest Chat control")

// Check the existing quest page before loading the chat module added by this quest.
const {
  filterQuestChatMessages,
  questChatHistoryKey,
  questChatHref,
  questChatKey,
  questChatTarget,
  QuestChatView,
} = await import("../../src/web/game/quest-chat.tsx")

// 2. Key, href, target, and history-key helpers.
need(
  questChatKey("u-owner", "proj-a", "q-open") === "quest-chat:u-owner:proj-a:q-open",
  "questChatKey format matches quest-chat:${person}:${project}:${quest}",
)
need(
  questChatKey("u-owner", "proj-a", "q-open") !== questChatKey("u-owner", "proj-a", "q-other"),
  "different quests produce distinct chat keys for draft separation",
)
need(
  questChatKey("u-owner", "proj-a", "q-open") !== questChatKey("u-other", "proj-a", "q-open"),
  "different people produce distinct chat keys",
)
need(
  questChatHref({ at: "w", id: "proj-a" }, "q-open") === "#w/proj-a/quest/q-open/chat",
  "questChatHref builds canonical hash route",
)
need(
  JSON.stringify(questChatTarget("proj-a", "q-open")) === JSON.stringify({ project: "proj-a", questChat: "q-open" }),
  "questChatTarget carries both project and questChat",
)
need(
  questChatHistoryKey("proj-a", "q-open") !== "proj-a",
  "quest chat history key stays separate from workspace history key",
)

// 3. Strict filtering by project AND questChat, sorted chronologically.
const allMsgs: Message[] = [
  { id: "m-ws", project: "proj-a", from: "you", by: owner.id, text: "workspace message", at: NOW - 5_000 },
  { id: "m-q1-late", project: "proj-a", questChat: "q-open", from: "god", text: "second reply", at: NOW - 1_000 },
  { id: "m-q1-early", project: "proj-a", questChat: "q-open", from: "you", by: owner.id, text: "first question", at: NOW - 4_000 },
  { id: "m-q2", project: "proj-a", questChat: "q-other", from: "you", by: owner.id, text: "other quest note", at: NOW - 3_000 },
  { id: "m-other-proj", project: "proj-b", questChat: "q-open", from: "you", by: owner.id, text: "other project same id", at: NOW - 2_000 },
]
const filtered = filterQuestChatMessages(allMsgs, "proj-a", "q-open")
need(
  filtered.map(m => m.id).join(",") === "m-q1-early,m-q1-late",
  `expected only proj-a/q-open chronologically, got ${filtered.map(m => m.id).join(",")}`,
)

// 4. Voice target normalization keeps optional questChat.
need(
  cleanVoiceTarget({ project: "proj-a", questChat: "q-open" }).questChat === "q-open",
  "voice cleanTarget keeps questChat",
)
need(
  cleanVoiceTarget({ project: "proj-a" }).questChat === undefined,
  "voice cleanTarget omits questChat when absent",
)

// 5. Outbox enqueue, localStorage persistence/reload, and wire payload retain questChat.
const storeMap = new Map<string, string>()
const origStorage = (globalThis as { localStorage?: Storage }).localStorage
;(globalThis as { localStorage?: Storage }).localStorage = {
  get length() { return storeMap.size },
  clear: () => storeMap.clear(),
  getItem: k => storeMap.get(k) ?? null,
  key: i => [...storeMap.keys()][i] ?? null,
  removeItem: k => { storeMap.delete(k) },
  setItem: (k, v) => { storeMap.set(k, v) },
}
try {
  const sent: Record<string, unknown>[] = []
  attach(payload => { sent.push(payload as Record<string, unknown>); return true }, () => {})
  onHello(owner.id)

  const qcKey = questChatKey(owner.id, "proj-a", "q-open")
  for (const chat of ["proj-a", questChatKey(owner.id, "proj-a", "q-other"), questChatKey("u-other", "proj-a", "q-open")]) {
    need(!enqueue({ person: owner.id, chat, target: () => questChatTarget("proj-a", "q-open"),
      text: "Wrong destination", files: [] }).ok, "a mismatched chat cannot send to the quest")
  }
  const resQuest = enqueue({
    person: owner.id,
    chat: qcKey,
    target: () => ({ project: "proj-a", questChat: "q-open" }),
    text: "Let's brainstorm options for quest 1.",
    files: [],
  })
  need(resQuest.ok, "enqueue quest chat succeeds")
  const rawSaved = JSON.parse(storeMap.get("ichor.outbox") ?? "[]") as { id: string; chat: string; target: { project?: string; questChat?: string } }[]
  need(rawSaved.length === 1, "one queued quest chat message persisted")
  need(rawSaved[0]!.chat === qcKey, "queued item keeps quest chat key")
  need(rawSaved[0]!.target.project === "proj-a", "queued item keeps project")
  need(rawSaved[0]!.target.questChat === "q-open", "queued item keeps questChat")
  need(sent.length === 1 && sent[0]!.questChat === "q-open" && sent[0]!.project === "proj-a", "wire payload sends project and questChat")

  // Simulate reload (onClose + onHello) before confirmation: questChat survives normalization.
  onClose()
  sent.length = 0
  onHello(owner.id)
  need(sent.length === 1 && sent[0]!.questChat === "q-open", "reloaded outbox re-sends questChat intact")
  onGot(rawSaved[0]!.id)

  onClose()
  storeMap.set("ichor.outbox", JSON.stringify([{ ...rawSaved[0]!, target: questChatTarget("proj-a", "q-other") }]))
  sent.length = 0
  onHello(owner.id)
  need(sent.length === 0, "reloading a mismatched quest cannot redirect the queued message")
  onGot(rawSaved[0]!.id)

  // Ordinary workspace send must omit questChat.
  const resWs = enqueue({
    person: owner.id,
    chat: "proj-a",
    target: () => ({ project: "proj-a" }),
    text: "Workspace note",
    files: [],
  })
  need(resWs.ok, "enqueue workspace chat succeeds")
  const wsWire = sent.at(-1)!
  need(wsWire.project === "proj-a" && !("questChat" in wsWire), "workspace wire payload omits questChat")
  const wsSaved = JSON.parse(storeMap.get("ichor.outbox") ?? "[]") as { id: string }[]
  if (wsSaved[0]) onGot(wsSaved[0].id)
} finally {
  onClose()
  ;(globalThis as { localStorage?: Storage }).localStorage = origStorage
  void useOutbox
}

// 6. Saying stream isolation between workspace chat and quest chats.
forgetSaying()
takePiece({ key: "s-ws", project: "proj-a", at: NOW, text: "Workspace streaming" })
takePiece({ key: "s-q1", project: "proj-a", questChat: "q-open", at: NOW + 1, text: "Quest 1 streaming" })
takePiece({ key: "s-q2", project: "proj-a", questChat: "q-other", at: NOW + 2, text: "Quest 2 streaming" })
need(
  replaces({ id: "r-q1", project: "proj-a", questChat: "q-open", text: "Quest 1 streaming done", at: NOW + 10 }) === "s-q1",
  "replaces matches only the matching questChat stream",
)
need(
  replaces({ id: "r-ws", project: "proj-a", text: "Workspace streaming done", at: NOW + 10 }) === "s-ws",
  "workspace reply does not hijack questChat stream",
)
need(sayingKeys().includes("s-q2"), "unrelated questChat stream remains untouched")
endSaying(["s-q2"])
forgetSaying()

// On reconnect a saved reply can arrive before its stream. Only suppress replays in that chat.
const turn = NOW + 20
replaces({ id: "saved-ws", project: projectA.id, turn, text: "Workspace reply" })
takePiece({ key: "live-quest", project: projectA.id, questChat: qOpen.id, at: turn, text: "Quest reply" })
need(sayingKeys().includes("live-quest"), "a saved workspace reply must not suppress a simultaneous quest stream")
takePiece({ key: "replay-ws", project: projectA.id, at: turn, text: "Workspace reply" })
need(!sayingKeys().includes("replay-ws"), "the saved workspace reply still suppresses its own replay")
forgetSaying()

// 7. QuestChatView renders only scoped messages, reachable summary toggle, composer when active, archived notice when locked.
const glance = questGlance(qOpen, { tasks: [], project: projectA, quests: [qOpen], leaders: [], servers: [], now: NOW })
const chatHtml = renderToStaticMarkup(createElement(QuestChatView, {
  q: qOpen,
  project: projectA,
  tasks: [],
  messages: allMsgs,
  speaking: [
    { key: "sp-ws", project: "proj-a", at: NOW, text: "Hidden workspace stream" },
    { key: "sp-q2", project: "proj-a", questChat: "q-other", at: NOW, text: "Hidden other quest stream" },
    { key: "sp-q1", project: "proj-a", questChat: "q-open", at: NOW, text: "Visible quest 1 stream" },
  ],
  users: [owner],
  projects: [projectA, projectB],
  quests: [qOpen, qOther],
  meId: owner.id,
  person: owner.id,
  glance,
  effectiveTone: "run",
  narrow: true,
  onBackToQuest: () => {},
}))
need(chatHtml.includes(`data-chat-key="${questChatKey(owner.id, "proj-a", "q-open")}"`), "QuestChatView exposes stable chat key")
need(chatHtml.includes("first question") && chatHtml.includes("second reply"), "scoped quest chat messages render")
need(!chatHtml.includes("workspace message"), "workspace message must not appear in quest chat")
need(!chatHtml.includes("other quest note"), "other quest message must not appear in quest chat")
need(!chatHtml.includes("other project same id"), "other project message must not appear in quest chat")
need(chatHtml.includes("Visible quest 1 stream"), "matching quest stream renders")
need(!chatHtml.includes("Hidden workspace stream"), "workspace stream must not appear in quest chat")
need(!chatHtml.includes("Hidden other quest stream"), "other quest stream must not appear in quest chat")
need(chatHtml.includes("gq-chat-summary-toggle") && chatHtml.includes('aria-expanded="false"'), "narrow view starts with collapsed reachable Summary toggle")
need(chatHtml.includes('class="say"'), "active quest chat renders Composer")

const archivedHtml = renderToStaticMarkup(createElement(QuestChatView, {
  q: qOpen,
  project: projectA,
  tasks: [],
  messages: allMsgs,
  users: [owner],
  projects: [projectA],
  quests: [qOpen],
  meId: owner.id,
  person: owner.id,
  glance,
  effectiveTone: "wait",
  locked: true,
  onBackToQuest: () => {},
}))
need(!archivedHtml.includes('class="say"'), "archived workspace hides Composer in quest chat")
need(archivedHtml.includes("This workspace is archived. Nothing runs."), "archived workspace shows archived notice in quest chat")

console.log("Quest chat page checks passed: isolation, outbox target retention, saying scope, owner entry, summary toggle, and archive guard.")
