/**
 * Focused unit regression checks for frontend redirection, quest-chat gold routing,
 * sw.js focused-window preference, and duplicated-number address scoping.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { inner, spoken, within, words, type Numbered, type Space } from "../../src/address.ts"
import type { Message, Project, Quest, User } from "../../src/types.ts"
import { collectGoldItems } from "../../src/web/game/chat/stream.tsx"
import { parseRoute } from "../../src/web/routes.ts"

const HARBOR = "0190000000010000000000aa"
const QUARRY = "0190000000020000000000bb"
const spaces: Space[] = [
  { id: HARBOR, name: "Harbor", was: ["old-harbor"] },
  { id: QUARRY, name: "Quarry" },
]
const quests: Numbered[] = [
  { id: "harbor-old-q1", n: 1, project: HARBOR },
  { id: "harbor-q2", n: 2, project: HARBOR },
  { id: "quarry-open-q1", n: 1, project: QUARRY },
]

// 1. Quest-chat message deep link round-trips through human URLs and parseRoute cleanly.
{
  const innerAddr = `w/${HARBOR}/quest/harbor-q2/chat/m-qchat-ask`
  const spokenUrl = words(innerAddr, spaces, quests)
  assert.equal(spokenUrl, "/harbor/2/chat/m-qchat-ask")
  assert.deepEqual(inner(spokenUrl!, spaces, quests), { to: innerAddr, found: true })
  const parsed = parseRoute(innerAddr)
  assert.equal(parsed.name, "workspace-quest")
  assert.equal(parsed.id, HARBOR)
  assert.equal(parsed.quest, "harbor-q2")
  assert.equal(parsed.target, "chat/m-qchat-ask")
}

// 2. Deferred /harbor/1 when Quarry Q1 IS loaded must stay scoped to Harbor with found: false (never Quarry Q1).
{
  const onlyQuarry = quests.filter(q => q.project === QUARRY)
  const deferred = inner("/harbor/1", spaces, onlyQuarry)
  assert.deepEqual(deferred, { to: `w/${HARBOR}/quest/1`, found: false })
  assert.equal(spoken("/harbor/1", spaces, onlyQuarry), "/harbor/1")
  // Once Harbor Q1 arrives, /harbor/1 resolves to harbor-old-q1, while /quarry/1 stays quarry-open-q1.
  assert.deepEqual(inner("/harbor/1", spaces, quests), { to: `w/${HARBOR}/quest/harbor-old-q1`, found: true })
  assert.deepEqual(inner("/quarry/1", spaces, quests), { to: `w/${QUARRY}/quest/quarry-open-q1`, found: true })
  assert.deepEqual(within(`/#w/${HARBOR}/quest/harbor-old-q1`, spaces, onlyQuarry), {
    to: `w/${HARBOR}/quest/harbor-old-q1`,
    found: true,
  })
}

// 3. collectGoldItems routes a quest-chat God question directly to QuestChat instead of failing in workspace chat.
{
  const now = 1_760_000_000_000
  const models = { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" }
  const projects: Project[] = [
    { id: HARBOR, name: "Harbor", url: "https://example.invalid/h.git", branch: "main", rule: "any", servers: [], push: "ask", models },
  ]
  const users: User[] = [{ id: "boss", name: "Boss", email: "boss@example.com", role: "owner", at: 1 }]
  const q2: Quest = {
    id: "harbor-q2", n: 2, project: HARBOR, title: "Signal Beacon", goal: "Install beacon",
    state: "working", round: 1, at: now - 60_000,
  }
  const qchatAsk: Message = {
    id: "m-qchat-ask", project: HARBOR, questChat: "harbor-q2", ownerOnly: true,
    from: "god", asks: true, text: "Which lens should we use?", answers: ["Fresnel", "Wide"], at: now - 10_000,
  }
  const wsAsk: Message = {
    id: "m-ws-ask", project: HARBOR, from: "god", asks: true,
    text: "Notify captains at dawn?", answers: ["Yes", "No"], at: now - 20_000,
  }
  const items = collectGoldItems({
    messages: [wsAsk],
    allMessages: [wsAsk, qchatAsk],
    quests: [q2],
    projects,
    users,
    guest: false,
    meId: "boss",
    now,
  })
  const qchatItem = items.find(i => i.targetId === "m-qchat-ask")
  const wsItem = items.find(i => i.targetId === "m-ws-ask")
  assert.ok(qchatItem, "Quest-chat God question must appear in gold items")
  assert.equal(qchatItem.route, `w/${HARBOR}/quest/harbor-q2/chat/m-qchat-ask`)
  assert.ok(qchatItem.label.includes("Which lens"), "Quest-chat item should keep its question text")
  assert.ok(wsItem, "Workspace God question must appear in gold items")
  assert.equal(wsItem.route, undefined, "Workspace God question jumps locally without route override")
}

// 4. sw.js openTarget prefers focused -> visible -> fallback Ichor page window when multiple tabs are open.
{
  const swSource = readFileSync(join(import.meta.dir, "../../src/web/sw.js"), "utf8")
  const listeners = new Map<string, (e: any) => void>()
  const makeWin = (url: string, opts: { focused?: boolean; visibilityState?: "visible" | "hidden" } = {}) => ({
    url,
    focused: Boolean(opts.focused),
    visibilityState: opts.visibilityState ?? "hidden",
    focusCalls: 0,
    messages: [] as unknown[],
    async focus() { this.focusCalls++ },
    postMessage(m: unknown) { this.messages.push(m) },
  })
  const hiddenWin = makeWin("https://ichor.example/quarry/chat", { visibilityState: "hidden" })
  const visibleWin = makeWin("https://ichor.example/harbor/chat", { visibilityState: "visible", focused: true })
  const runner = new Function(
    "addEventListener", "skipWaiting", "caches", "clients", "registration", "navigator", "location", "fetch", "Notification",
    swSource,
  )
  runner(
    (type: string, fn: (e: any) => void) => listeners.set(type, fn),
    async () => {},
    { keys: async () => [], delete: async () => {}, open: async () => ({ put: async () => {} }) },
    { claim: async () => {}, matchAll: async () => [hiddenWin, visibleWin], openWindow: async () => null },
    { showNotification: async () => {}, getNotifications: async () => [], pushManager: { getSubscription: async () => null } },
    { setAppBadge: async () => {}, clearAppBadge: async () => {} },
    { origin: "https://ichor.example" },
    async () => Response.json({ ok: true }),
    { maxActions: 2 },
  )
  let pending: Promise<unknown> = Promise.resolve()
  listeners.get("notificationclick")!({
    action: "",
    notification: { data: { url: "/inbox/ask-harbor-q2" }, close() {} },
    waitUntil: (p: Promise<unknown>) => { pending = p },
  })
  await pending
  assert.equal(visibleWin.focusCalls, 1, "Focused/visible Ichor window should be preferred over hidden tab")
  assert.deepEqual(visibleWin.messages, [{ go: "https://ichor.example/inbox/ask-harbor-q2" }])
  assert.equal(hiddenWin.messages.length, 0)
}

console.log("Redirect & question unit checks passed (quest-chat deep links, deferred Q1 scope, gold routing, SW focused tab).")
