/**
 * Focused regression test for pending draft privacy & separation (routes.md item 2):
 * - History notes (readNoteDraft / writeNoteDraft / clearNoteDraft / NoteComposer)
 * - Quest / board / chat / deadline / takeback / teach.try drafts (useKeptText / hasText)
 *
 * Proves:
 * 1. Cross-account isolation on a shared browser (member -> member, member -> owner, owner -> second owner)
 * 2. Anonymous drafts (unauthenticated me=undefined and unattributed legacy keys on shared workspaces) never leak to another person
 * 3. Local "owner" legacy key compatibility on private workspaces and owner-only surfaces
 * 4. Switching back preserves each person's own draft
 * 5. Disconnect/reconnect preserves the signed-in person's draft
 * 6. Revocation (locked / nogod / role=guest / project removed) hides drafts immediately and blocks writes
 * 7. Stale callbacks (in-flight NoteComposer send and captured useKeptText setters) never corrupt another person's UI or storage
 * 8. Storage unavailable (localStorage throwing) keeps per-reader drafts usable in memory, isolated, and switch-back safe
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Project, Quest, User } from "../../src/types.ts"
import { findChromium } from "../logo-shots.ts"
import { serveModule } from "../page-kit.ts"

const REPO = resolve(import.meta.dir, "../..")

// ==========================================================================
// 1. PURE BUN + SSR REGRESSION CHECKS
// ==========================================================================

function makeMemoryStorage() {
  const data = new Map<string, string>()
  let failGet = false
  let failSet = false
  let failRemove = false
  return {
    data,
    setFailure(opts: { get?: boolean; set?: boolean; remove?: boolean }) {
      if (opts.get !== undefined) failGet = opts.get
      if (opts.set !== undefined) failSet = opts.set
      if (opts.remove !== undefined) failRemove = opts.remove
    },
    getItem(key: string) {
      if (failGet) throw new Error("Storage unavailable (get)")
      return data.get(key) ?? null
    },
    setItem(key: string, value: string) {
      if (failSet) throw new Error("QuotaExceededError")
      data.set(key, value)
    },
    removeItem(key: string) {
      if (failRemove) throw new Error("Storage unavailable (remove)")
      data.delete(key)
    },
    clear() {
      data.clear()
    },
    allValues() {
      return [...data.values()].join("\n")
    },
  }
}

const local = makeMemoryStorage()
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: local })

const { useLiveStore } = await import("../../src/web/live.ts")
const { readNoteDraft, writeNoteDraft, clearNoteDraft, NoteComposer } = await import("../../src/web/game/notes.tsx")
const { hasText } = await import("../../src/web/kept-text.ts")
const { QuestPageView } = await import("../../src/web/game/quest.tsx")
const { QuestDeadline } = await import("../../src/web/game/quest/deadline.tsx")
const { TakeBack } = await import("../../src/web/game/takeback.tsx")
const { TeachTry } = await import("../../src/web/teach/try.tsx")

const models: Project["models"] = {
  god: "atelier/spark:medium",
  leader: "atelier/spark:high",
  party: "atelier/spark:medium",
  judge: "atelier/spark:high",
  helper: "atelier/spark:low",
}

const owner: User = { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 }
const owner2: User = { id: "u-owner-2", name: "Owner Two", email: "owner2@example.invalid", role: "owner", at: 2 }
const river: User = { id: "u-river", name: "River", email: "river@example.invalid", role: "member", at: 3 }
const maya: User = { id: "u-maya", name: "Maya", email: "maya@example.invalid", role: "member", at: 4 }
const revokedRiver: User = { ...river, role: "guest" }

const sharedProj: Project = {
  id: "harbor",
  name: "Harbor",
  url: "https://example.invalid/harbor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models,
  members: [river.id, maya.id],
}

const soloProj: Project = {
  id: "solo",
  name: "Solo",
  url: "https://example.invalid/solo.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models,
}

const qShared: Quest = {
  id: "q-shared",
  n: 1,
  project: sharedProj.id,
  title: "Shared quest",
  goal: "Shared goal",
  state: "push?",
  round: 1,
  at: 1000,
}

const qSolo: Quest = {
  id: "q-solo",
  n: 2,
  project: soloProj.id,
  title: "Solo quest",
  goal: "Solo goal",
  state: "asking",
  round: 1,
  at: 1000,
}

const qTaken: Quest = {
  id: "q-taken",
  n: 3,
  project: soloProj.id,
  title: "Taken quest",
  goal: "Taken goal",
  state: "stopped",
  round: 1,
  at: 1000,
  undo: { state: "taken", at: 2000 },
}

function setLive(opts: {
  me?: User
  state?: "opening" | "open" | "closed" | "locked" | "nogod"
  seen?: boolean
  projects?: Project[]
  quests?: Quest[]
  hellos?: number
}) {
  const prev = useLiveStore.getState()
  const projects = opts.projects ?? [sharedProj, soloProj]
  const quests = opts.quests ?? [qShared, qSolo, qTaken]
  const projectById = new Map(projects.map(p => [p.id, p]))
  const nextState = opts.state ?? (opts.me ? "open" : "opening")
  const seen = opts.seen ?? Boolean(opts.me)
  const hellos = opts.hellos ?? prev.hellos
  const nextSnap = {
    ...prev.snap,
    me: opts.me,
    state: nextState,
    seen,
    project: projects,
    quest: quests,
    hellos,
  }
  useLiveStore.setState({
    me: opts.me,
    state: nextState,
    seen,
    project: projects,
    quest: quests,
    projectById,
    hellos,
    snap: nextSnap,
  })
}

let passed = 0
function check(name: string, fn: () => void) {
  fn()
  passed++
}

// 1a. History Notes: cross-account isolation, legacy anonymous draft blocking, private owner compat, switch-back
check("notes: cross-account isolation and switch-back on shared workspace", () => {
  local.clear()
  setLive({ me: river })
  writeNoteDraft(sharedProj.id, "River private note")
  assert.equal(readNoteDraft(sharedProj.id), "River private note")
  assert.equal(local.getItem(`text tavern ${sharedProj.id}`), null, "Member must not write unscoped legacy tavern key")

  setLive({ me: maya })
  assert.equal(readNoteDraft(sharedProj.id), "", "Maya must not see River's note draft")
  writeNoteDraft(sharedProj.id, "Maya private note")
  assert.equal(readNoteDraft(sharedProj.id), "Maya private note")

  setLive({ me: owner })
  assert.equal(readNoteDraft(sharedProj.id), "", "Local owner must not see member note draft on shared workspace")
  writeNoteDraft(sharedProj.id, "Owner harbor note")
  assert.equal(readNoteDraft(sharedProj.id), "Owner harbor note")

  setLive({ me: owner2 })
  assert.equal(readNoteDraft(sharedProj.id), "", "Second owner must not see local owner or member draft")
  writeNoteDraft(sharedProj.id, "Owner2 harbor note")

  // Switch back preserves every account's own draft
  setLive({ me: river })
  assert.equal(readNoteDraft(sharedProj.id), "River private note", "Switching back to River must preserve River's draft")
  setLive({ me: maya })
  assert.equal(readNoteDraft(sharedProj.id), "Maya private note", "Switching back to Maya must preserve Maya's draft")
  setLive({ me: owner })
  assert.equal(readNoteDraft(sharedProj.id), "Owner harbor note", "Switching back to owner must preserve owner's draft")
  setLive({ me: owner2 })
  assert.equal(readNoteDraft(sharedProj.id), "Owner2 harbor note", "Switching back to owner2 must preserve owner2's draft")
})

check("notes: legacy unscoped (anonymous) key hidden on shared workspace and non-owner, preserved for local owner on private workspace", () => {
  local.clear()
  local.setItem(`text tavern ${sharedProj.id}`, "Unscoped shared draft")
  local.setItem(`text tavern ${soloProj.id}`, "Legacy solo owner draft")

  setLive({ me: river })
  assert.equal(readNoteDraft(sharedProj.id), "", "River must not inherit unscoped shared draft")
  assert.equal(readNoteDraft(soloProj.id), "", "River must not inherit unscoped solo draft")

  setLive({ me: owner2 })
  assert.equal(readNoteDraft(sharedProj.id), "", "Second owner must not inherit unscoped shared draft")
  assert.equal(readNoteDraft(soloProj.id), "", "Second owner must not inherit unscoped solo draft")

  setLive({ me: owner })
  assert.equal(readNoteDraft(sharedProj.id), "", "Local owner must not inherit unscoped draft on shared workspace")
  assert.equal(readNoteDraft(soloProj.id), "Legacy solo owner draft", "Local owner keeps legacy key on private workspace")
  writeNoteDraft(soloProj.id, "Updated solo owner draft")
  assert.equal(local.getItem(`text tavern ${soloProj.id}`), "Updated solo owner draft")
  clearNoteDraft(soloProj.id)
  assert.equal(local.getItem(`text tavern ${soloProj.id}`), null)
})

check("notes: anonymous writes never persist or leak to another person", () => {
  local.clear()
  setLive({ me: undefined, state: "opening", seen: false })
  writeNoteDraft(sharedProj.id, "Anonymous shared draft")
  writeNoteDraft(soloProj.id, "Anonymous solo draft")
  assert.equal(local.data.size, 0, "Anonymous write must not touch localStorage")
  assert.equal(readNoteDraft(sharedProj.id), "")
  assert.equal(readNoteDraft(soloProj.id), "")

  setLive({ me: owner })
  assert.equal(readNoteDraft(soloProj.id), "", "Owner must not see anonymous draft")
  assert.equal(readNoteDraft(sharedProj.id), "", "Owner must not see anonymous shared draft")

  setLive({ me: river })
  assert.equal(readNoteDraft(sharedProj.id), "", "River must not see anonymous draft")
})

check("notes: revocation (locked, nogod, guest role, project removed) hides drafts and blocks writes", () => {
  local.clear()
  setLive({ me: river })
  writeNoteDraft(sharedProj.id, "River before revoke")
  assert.equal(readNoteDraft(sharedProj.id), "River before revoke")

  // Locked (401)
  setLive({ me: undefined, state: "locked", seen: false, projects: [] })
  assert.equal(readNoteDraft(sharedProj.id), "", "Locked session must see empty draft")
  writeNoteDraft(sharedProj.id, "Should not store when locked")
  assert.equal(local.allValues().includes("Should not store when locked"), false)

  // Demoted to guest role
  setLive({ me: revokedRiver, state: "open", seen: true, projects: [] })
  assert.equal(readNoteDraft(sharedProj.id), "", "Guest role must see empty draft")
  writeNoteDraft(sharedProj.id, "Should not store when guest")
  assert.equal(local.allValues().includes("Should not store when guest"), false)

  // Removed from harbor while still having another project
  setLive({ me: river, state: "open", seen: true, projects: [soloProj] })
  assert.equal(readNoteDraft(sharedProj.id), "", "Removed project must not expose draft")

  // Re-granted access restores River's own draft
  setLive({ me: river, state: "open", seen: true, projects: [sharedProj, soloProj] })
  assert.equal(readNoteDraft(sharedProj.id), "River before revoke", "Re-granted River restores own draft")
})

check("notes: storage unavailable keeps per-reader memory fallback, switch-back, and revocation isolation", () => {
  local.clear()
  local.setFailure({ get: true, set: true, remove: true })
  try {
    setLive({ me: river })
    writeNoteDraft(sharedProj.id, "River memory-only")
    assert.equal(readNoteDraft(sharedProj.id), "River memory-only")

    setLive({ me: maya })
    assert.equal(readNoteDraft(sharedProj.id), "", "Maya must not see River's memory-only draft")
    writeNoteDraft(sharedProj.id, "Maya memory-only")
    assert.equal(readNoteDraft(sharedProj.id), "Maya memory-only")

    setLive({ me: undefined, state: "locked", seen: false, projects: [] })
    assert.equal(readNoteDraft(sharedProj.id), "", "Revoked session must not see memory-only draft")

    setLive({ me: river })
    assert.equal(readNoteDraft(sharedProj.id), "River memory-only", "Switching back to River preserves memory-only draft")

    clearNoteDraft(sharedProj.id)
    assert.equal(readNoteDraft(sharedProj.id), "")
  } finally {
    local.setFailure({ get: false, set: false, remove: false })
  }
})

check("notes: secret redaction", () => {
  local.clear()
  const secret = "sk_test_1234567890abcdef123456"
  setLive({ me: river })
  writeNoteDraft(sharedProj.id, `token=${secret}`)
  assert.equal(local.allValues().includes(secret), false, "Secret must be redacted in localStorage")
})

// 1b. Kept-text SSR & hasText isolation across NoteComposer, QuestPageView, QuestDeadline, TakeBack, TeachTry
check("kept-text SSR: NoteComposer, QuestPageView, QuestDeadline, TakeBack, TeachTry isolate accounts", () => {
  local.clear()
  // Seed legacy unscoped keys
  local.setItem(`text tavern ${sharedProj.id}`, "LEGACY_SHARED_TAVERN")
  local.setItem(`text quest ${qShared.id}`, "LEGACY_SHARED_QUEST")
  local.setItem(`text quest ${qShared.id} change`, "LEGACY_SHARED_CHANGE")
  local.setItem(`text quest ${qSolo.id}`, "LEGACY_SOLO_QUEST")
  local.setItem(`text quest ${qTaken.id} repair`, "OWNER_REPAIR_DRAFT")
  local.setItem(`text quest ${qShared.id} deadline`, "Friday by 4 pm")
  local.setItem("text teach.try", "OWNER_TEACH_WISH")

  // River sees NONE of the legacy keys
  setLive({ me: river })
  assert.equal(hasText(`quest ${qShared.id}`), false, "River must not see legacy shared quest draft")
  assert.equal(hasText(`quest ${qTaken.id} repair`), false, "River must not see owner repair draft")
  const riverNoteHtml = renderToStaticMarkup(createElement(NoteComposer, { projectId: sharedProj.id, me: river }))
  assert.equal(riverNoteHtml.includes("LEGACY_SHARED_TAVERN"), false, "NoteComposer SSR leaked legacy draft to River")

  // Second owner sees NONE of local owner's legacy keys
  setLive({ me: owner2 })
  assert.equal(hasText(`quest ${qShared.id}`), false, "Owner2 must not see legacy shared quest draft")
  assert.equal(hasText(`quest ${qSolo.id}`), false, "Owner2 must not see local owner solo quest draft")
  assert.equal(hasText(`quest ${qTaken.id} repair`), false, "Owner2 must not see local owner repair draft")
  const owner2TakebackHtml = renderToStaticMarkup(createElement(TakeBack, { q: qTaken, canAct: true, tell: () => true }))
  assert.equal(owner2TakebackHtml.includes("OWNER_REPAIR_DRAFT"), false, "TakeBack SSR leaked local owner repair draft to owner2")
  const owner2TeachHtml = renderToStaticMarkup(createElement(TeachTry, {}))
  assert.equal(owner2TeachHtml.includes("OWNER_TEACH_WISH"), false, "TeachTry SSR leaked local owner wish to owner2")

  // Local owner keeps private/owner-only legacy keys, NOT shared unscoped keys
  setLive({ me: owner })
  assert.equal(hasText(`quest ${qShared.id}`), false, "Local owner must not see legacy unscoped key on shared workspace")
  assert.equal(hasText(`quest ${qSolo.id}`), true, "Local owner keeps legacy key on private workspace")
  assert.equal(hasText(`quest ${qTaken.id} repair`), true, "Local owner keeps legacy repair key")
  const ownerTakebackHtml = renderToStaticMarkup(createElement(TakeBack, { q: qTaken, canAct: true, tell: () => true }))
  assert.equal(ownerTakebackHtml.includes("OWNER_REPAIR_DRAFT"), true, "Local owner TakeBack keeps legacy repair draft")
  const ownerTeachHtml = renderToStaticMarkup(createElement(TeachTry, {}))
  assert.equal(ownerTeachHtml.includes("OWNER_TEACH_WISH"), true, "Local owner TeachTry keeps legacy wish")

  // QuestPageView with explicit me prop isolates drafts and guest sees nothing
  setLive({ me: owner })
  const guestQuestHtml = renderToStaticMarkup(createElement(QuestPageView, {
    q: qSolo,
    questId: qSolo.id,
    tasks: [],
    quests: [qSolo],
    allTasks: [],
    messages: [],
    servers: [],
    project: soloProj,
    leaders: [],
    users: [owner],
    media: [],
    notes: [],
    me: undefined,
    guest: true,
    backTo: "",
    backLabel: "Back",
    backShort: "Back",
    tell: () => true,
  }))
  assert.equal(guestQuestHtml.includes("LEGACY_SOLO_QUEST"), false, "Guest QuestPageView must not see owner draft")

  // QuestDeadline for owner2 sees no owner deadline draft
  setLive({ me: owner2 })
  const owner2DeadlineHtml = renderToStaticMarkup(createElement(QuestDeadline, { q: qShared, me: owner2 }))
  assert.equal(owner2DeadlineHtml.includes("Friday by 4 pm"), false, "Owner2 QuestDeadline must not see owner draft")
})

console.log(`draft-privacy part 1 (pure + SSR): ${passed} checks passed`)

// ==========================================================================
// 2. SANDBOXED CHROME INTERACTIVE REACT DOM CHECKS (ONE BROWSER AT A TIME)
// ==========================================================================

const chromeBin = findChromium()
if (!chromeBin) {
  throw new Error("Chromium is required for interactive draft-privacy verification.")
}

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const s = createServer()
    s.unref()
    s.on("error", reject)
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address()
      s.close(() => resolvePort(typeof addr === "object" && addr ? addr.port : 0))
    })
  })
}

async function runSandboxedChrome(url: string): Promise<{ passed: number; log: string[] }> {
  const profileDir = mkdtempSync(join(tmpdir(), "ichor-draft-sbx-"))
  const cdpPort = await freePort()
  const isShell = chromeBin!.includes("headless-shell") || chromeBin!.endsWith("headless_shell")
  const proc = Bun.spawn([
    chromeBin!,
    ...(isShell ? [] : ["--headless=new"]),
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--mute-audio",
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profileDir}`,
    "about:blank",
  ], { stdout: "ignore", stderr: "pipe" })

  let errLog = ""
  if (proc.stderr && typeof proc.stderr !== "number") {
    const reader = proc.stderr.getReader()
    const dec = new TextDecoder()
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          if (errLog.length < 4000) errLog += dec.decode(value)
        }
      } catch {}
    })()
  }

  let ws: WebSocket | undefined
  try {
    let pageWs = ""
    for (let i = 0; i < 120; i++) {
      if (proc.exitCode !== null) break
      try {
        const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json()) as { type: string; webSocketDebuggerUrl?: string }[]
        const target = list.find(t => t.type === "page" && t.webSocketDebuggerUrl)
        if (target?.webSocketDebuggerUrl) { pageWs = target.webSocketDebuggerUrl; break }
      } catch {}
      await Bun.sleep(100)
    }
    if (!pageWs) throw new Error(`Sandboxed Chrome failed to start: ${errLog.trim()}`)

    ws = new WebSocket(pageWs)
    await new Promise<void>((res, rej) => {
      ws!.addEventListener("open", () => res(), { once: true })
      ws!.addEventListener("error", () => rej(new Error("CDP socket failed")), { once: true })
    })

    let seq = 0
    const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>()
    ws.addEventListener("message", ev => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: any; error?: { message: string } }
      if (msg.id !== undefined) {
        const p = pending.get(msg.id)
        if (p) {
          pending.delete(msg.id)
          if (msg.error) p.rej(new Error(msg.error.message))
          else p.res(msg.result)
        }
      }
    })
    const cdp = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((res, rej) => {
        const id = ++seq
        pending.set(id, { res, rej })
        ws!.send(JSON.stringify({ id, method, params }))
      })

    await cdp("Page.enable")
    await cdp("Runtime.enable")
    await cdp("Page.navigate", { url })

    const evalPage = async <T = any>(expression: string): Promise<T> => {
      const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) {
        const desc = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text
        throw new Error(`Browser eval error: ${desc}`)
      }
      return r.result?.value as T
    }

    const end = Date.now() + 25_000
    while (Date.now() < end) {
      const state = await evalPage<{ done: boolean; error?: string; passed?: number; log?: string[] } | null>("window.__draftResult || null")
      if (state?.done) {
        if (state.error) throw new Error(state.error)
        return { passed: state.passed ?? 0, log: state.log ?? [] }
      }
      await Bun.sleep(50)
    }
    throw new Error("Timed out waiting for browser draft-privacy suite")
  } finally {
    try { ws?.close() } catch {}
    try { proc.kill(9) } catch {}
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

const tmpDir = mkdtempSync(join(tmpdir(), "ichor-draft-harness-"))
const entryFile = join(tmpDir, "harness.tsx")

writeFileSync(entryFile, `
// Install mock WebSocket BEFORE importing live.ts so change("tavern", ...) uses our controllable socket!
const sentOrders: Array<{ raw: any; ws: MockWS }> = []
let activeWs: MockWS | null = null

class MockWS extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  readyState = 1
  url: string
  onopen: ((ev: any) => void) | null = null
  onmessage: ((ev: any) => void) | null = null
  onclose: ((ev: any) => void) | null = null
  onerror: ((ev: any) => void) | null = null
  constructor(url: string) {
    super()
    this.url = url
    activeWs = this
    queueMicrotask(() => {
      this.readyState = 1
      this.onopen?.(new Event("open"))
    })
  }
  send(data: string) {
    sentOrders.push({ raw: JSON.parse(data), ws: this })
  }
  receive(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) })
  }
  close() {
    this.readyState = 3
  }
}
;(globalThis as any).WebSocket = MockWS

const React = await import("react")
const { useState } = React
const { createRoot } = await import("react-dom/client")
const { flushSync } = await import("react-dom")
const { useLiveStore } = await import(${JSON.stringify(join(REPO, "src/web/live.ts"))})
const { useKeptText, hasText } = await import(${JSON.stringify(join(REPO, "src/web/kept-text.ts"))})
const { NoteComposer, readNoteDraft } = await import(${JSON.stringify(join(REPO, "src/web/game/notes.tsx"))})
const { QuestDeadline } = await import(${JSON.stringify(join(REPO, "src/web/game/quest/deadline.tsx"))})
const { TakeBack } = await import(${JSON.stringify(join(REPO, "src/web/game/takeback.tsx"))})
const { TeachTry } = await import(${JSON.stringify(join(REPO, "src/web/teach/try.tsx"))})

const models = {
  god: "atelier/spark:medium",
  leader: "atelier/spark:high",
  party: "atelier/spark:medium",
  judge: "atelier/spark:high",
  helper: "atelier/spark:low",
}
const owner = { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 } as const
const owner2 = { id: "u-owner-2", name: "Owner Two", email: "owner2@example.invalid", role: "owner", at: 2 } as const
const river = { id: "u-river", name: "River", email: "river@example.invalid", role: "member", at: 3 } as const
const maya = { id: "u-maya", name: "Maya", email: "maya@example.invalid", role: "member", at: 4 } as const

const sharedProj = { id: "harbor", name: "Harbor", url: "https://example.invalid/harbor.git", branch: "main", rule: "any", servers: [], push: "ask", models, members: [river.id, maya.id] }
const soloProj = { id: "solo", name: "Solo", url: "https://example.invalid/solo.git", branch: "main", rule: "any", servers: [], push: "ask", models }
const cinderProj = { id: "cinder", name: "Cinder", url: "https://example.invalid/cinder.git", branch: "main", rule: "any", servers: [], push: "ask", models }
const qShared = { id: "q-shared", n: 1, project: "harbor", title: "Shared", goal: "Goal", state: "push?", round: 1, at: 1000 }
const qSolo = { id: "q-solo", n: 2, project: "solo", title: "Solo", goal: "Goal", state: "asking", round: 1, at: 1000 }
const qTaken = { id: "q-taken", n: 3, project: "solo", title: "Taken", goal: "Goal", state: "stopped", round: 1, at: 1000, undo: { state: "taken", at: 2000 } }

function setLive(opts: { me?: any; state?: any; seen?: boolean; projects?: any[]; quests?: any[]; hellos?: number }) {
  const prev = useLiveStore.getState()
  const projects = opts.projects ?? [sharedProj, soloProj, cinderProj]
  const quests = opts.quests ?? [qShared, qSolo, qTaken]
  const projectById = new Map(projects.map((p: any) => [p.id, p]))
  const state = opts.state ?? (opts.me ? "open" : "opening")
  const seen = opts.seen ?? Boolean(opts.me)
  const hellos = opts.hellos ?? prev.hellos
  flushSync(() => {
    useLiveStore.setState({
      me: opts.me,
      state,
      seen,
      project: projects,
      quest: quests,
      projectById,
      hellos,
      snap: { ...prev.snap, me: opts.me, state, seen, project: projects, quest: quests, hellos },
    })
  })
}

function assertEq(actual: unknown, expected: unknown, msg: string) {
  if (actual !== expected) {
    throw new Error(msg + " (expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual) + ")")
  }
}

function setInputValue(el: HTMLTextAreaElement | HTMLInputElement, val: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, val)
  flushSync(() => {
    el.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

const wait = (ms = 25) => new Promise(r => setTimeout(r, ms))
const log: string[] = []
let passed = 0

async function run() {
  // Complete real live.ts handshake over MockWS so change("tavern", ...) uses the real live socket.
  await wait(30)
  activeWs!.receive({
    hello: "draft-privacy-test",
    me: river,
    docs: { project: [sharedProj, soloProj, cinderProj], quest: [qShared, qSolo, qTaken] },
  })
  await wait(30)
  const container = document.getElementById("app")!
  const root = createRoot(container)

  // --- TEST 1: useKeptText live switching, anonymous isolation, reconnect, revocation, stale callbacks, storage failure ---
  {
    localStorage.clear()
    let latestSetter: (next: string, sent?: string) => void = () => {}
    let latestValue = ""
    function HookProbe({ field }: { field: string }) {
      const [val, setVal] = useKeptText(field)
      latestSetter = setVal
      latestValue = val
      return React.createElement("textarea", {
        id: "probe",
        value: val,
        onChange: (e: any) => setVal(e.target.value),
      })
    }

    // Start anonymous -> type anonymous draft -> must NOT leak to signed-in user or localStorage
    setLive({ me: undefined, state: "opening", seen: false })
    flushSync(() => root.render(React.createElement(HookProbe, { field: "quest q-shared" })))
    const putAnon = latestSetter
    setInputValue(document.getElementById("probe") as HTMLTextAreaElement, "Anonymous secret")
    assertEq(latestValue, "Anonymous secret", "Anonymous local state works ephemerally")
    assertEq(localStorage.length, 0, "Anonymous typing must not write to localStorage")

    // Sign in as River -> anonymous draft must vanish immediately
    setLive({ me: river })
    assertEq(latestValue, "", "River must not see anonymous draft")
    assertEq((document.getElementById("probe") as HTMLTextAreaElement).value, "", "Textarea must clear on switch from anonymous to River")

    // Stale putAnon must not overwrite River
    flushSync(() => putAnon("Late anon overwrite"))
    assertEq(latestValue, "", "Stale anonymous setter must not overwrite River")

    // River writes draft, capture putRiver
    const putRiver = latestSetter
    setInputValue(document.getElementById("probe") as HTMLTextAreaElement, "River quest draft")
    assertEq(latestValue, "River quest draft", "River draft set")

    // Switch to Maya -> sees "", writes Maya's draft
    setLive({ me: maya })
    assertEq(latestValue, "", "Maya must not see River's draft")
    assertEq((document.getElementById("probe") as HTMLTextAreaElement).value, "", "Textarea immediately cleared for Maya")
    setInputValue(document.getElementById("probe") as HTMLTextAreaElement, "Maya quest draft")
    assertEq(latestValue, "Maya quest draft", "Maya draft set")

    // Stale putRiver must not clobber Maya or corrupt River's storage
    flushSync(() => putRiver("Stale from River"))
    assertEq(latestValue, "Maya quest draft", "Stale putRiver must not overwrite Maya UI")
    flushSync(() => putRiver(""))
    assertEq(latestValue, "Maya quest draft", "Stale putRiver('') must not clear Maya UI")

    // Reconnect while Maya is signed in (closed -> open)
    setLive({ me: maya, state: "closed", seen: true })
    assertEq(latestValue, "Maya quest draft", "Disconnect keeps Maya draft")
    setInputValue(document.getElementById("probe") as HTMLTextAreaElement, "Maya offline edit")
    setLive({ me: maya, state: "open", seen: true, hellos: 2 })
    assertEq(latestValue, "Maya offline edit", "Reconnect preserves Maya offline edit")

    // Switch back to River -> River's draft is intact (not corrupted by stale putRiver!)
    setLive({ me: river })
    assertEq(latestValue, "River quest draft", "Switch back restores River's exact draft")

    // Revocation: 401 locked
    const putRiverBeforeRevoke = latestSetter
    setLive({ me: undefined, state: "locked", seen: false, projects: [] })
    assertEq(latestValue, "", "Revocation (locked) clears UI immediately")
    flushSync(() => putRiverBeforeRevoke("Late after revoke"))
    assertEq(latestValue, "", "Stale callback after revocation must not restore UI")

    // Revocation: guest role
    setLive({ me: river })
    assertEq(latestValue, "River quest draft", "Re-sign-in as River restores draft")
    setLive({ me: { ...river, role: "guest" }, state: "open", seen: true, projects: [] })
    assertEq(latestValue, "", "Guest role revocation clears UI immediately")

    // Revocation: project removed from projectById (while another project remains)
    setLive({ me: river, state: "open", seen: true, projects: [sharedProj, soloProj] })
    assertEq(latestValue, "River quest draft", "Restored access shows River draft")
    setLive({ me: river, state: "open", seen: true, projects: [soloProj] })
    assertEq(latestValue, "", "Removing workspace access clears quest draft immediately")

    // Storage unavailable (throwing localStorage): preserves per-reader draft across remount and switch-back, clears on revocation
    localStorage.clear()
    const origGet = Storage.prototype.getItem
    const origSet = Storage.prototype.setItem
    const origRem = Storage.prototype.removeItem
    Storage.prototype.getItem = () => { throw new Error("QuotaExceededError") }
    Storage.prototype.setItem = () => { throw new Error("QuotaExceededError") }
    Storage.prototype.removeItem = () => { throw new Error("QuotaExceededError") }
    try {
      setLive({ me: river, state: "open", seen: true, projects: [sharedProj, soloProj] })
      flushSync(() => root.render(React.createElement(HookProbe, { field: "quest q-shared" })))
      setInputValue(document.getElementById("probe") as HTMLTextAreaElement, "River mem draft")
      // Unmount and remount
      flushSync(() => root.render(React.createElement("div")))
      flushSync(() => root.render(React.createElement(HookProbe, { field: "quest q-shared" })))
      assertEq(latestValue, "River mem draft", "Storage-unavailable draft survives remount for same reader")
      // Switch to Maya
      setLive({ me: maya })
      assertEq(latestValue, "", "Maya must not see River's storage-unavailable draft")
      setInputValue(document.getElementById("probe") as HTMLTextAreaElement, "Maya mem draft")
      // Switch back to River
      setLive({ me: river })
      assertEq(latestValue, "River mem draft", "Switch back preserves River's storage-unavailable draft")
      // Revocation hides it
      setLive({ me: undefined, state: "locked", seen: false, projects: [] })
      assertEq(latestValue, "", "Revocation hides storage-unavailable draft")
    } finally {
      Storage.prototype.getItem = origGet
      Storage.prototype.setItem = origSet
      Storage.prototype.removeItem = origRem
    }
    passed++
    log.push("browser: useKeptText isolation/anonymous/reconnect/revocation/stale/storage-unavailable OK")
  }

  // --- TEST 2: NoteComposer live switching, stale change("tavern") callbacks (ok, offline, edit-in-flight, revoke), private vs shared ---
  {
    localStorage.clear()
    localStorage.setItem("text tavern harbor", "LEGACY_SHARED_SHOULD_HIDE")
    sentOrders.length = 0

    setLive({ me: river })
    flushSync(() => root.render(React.createElement(NoteComposer, { projectId: "harbor" })))
    const getTa = () => container.querySelector("textarea.gn-input") as HTMLTextAreaElement
    const getBtn = () => container.querySelector('button[type="submit"]') as HTMLButtonElement
    const getStatus = () => container.querySelector(".gn-status")?.textContent ?? ""

    assertEq(getTa().value, "", "NoteComposer must not show legacy shared tavern draft to River")

    // Local owner on shared workspace must ALSO not see legacy shared key
    setLive({ me: owner })
    assertEq(getTa().value, "", "NoteComposer must not show legacy shared tavern draft to local owner")

    // River writes and submits -> keep change("tavern") pending -> switch to Maya -> resolve ok
    setLive({ me: river })
    setInputValue(getTa(), "River in-flight ok")
    flushSync(() => getBtn().click())
    await wait(20)
    const req1 = sentOrders.pop()
    if (!req1 || req1.raw.order !== "tavern") throw new Error("Expected tavern order to be sent")
    assertEq(getBtn().disabled, true, "Submit disabled while sending")

    // Switch to Maya while River's request is still pending
    setLive({ me: maya })
    assertEq(getTa().value, "", "Maya sees empty NoteComposer")
    assertEq(getStatus(), "", "Maya sees no status from River")
    setInputValue(getTa(), "Maya safe note")
    assertEq(getBtn().disabled, false, "Maya can submit even while River's old request is pending")

    // Now River's request succeeds late!
    activeWs!.receive({ ack: req1.raw.ack })
    await wait(30)
    assertEq(getTa().value, "Maya safe note", "Late ok ack for River must not clear Maya's textarea")
    assertEq(getStatus(), "", "Late ok ack for River must not set status for Maya")
    // Switch back to River: River's sent draft was cleanly cleared because it succeeded and matched!
    setLive({ me: river })
    assertEq(getTa().value, "", "River's successfully sent draft cleared when switching back")
    // Switch back to Maya: Maya's draft is still intact!
    setLive({ me: maya })
    assertEq(getTa().value, "Maya safe note", "Maya's draft still intact")

    // Case 2: River sends -> switch to Maya -> River's request fails offline -> Maya untouched, River's draft preserved!
    setLive({ me: river })
    setInputValue(getTa(), "River offline retry")
    flushSync(() => getBtn().click())
    await wait(20)
    const req2 = sentOrders.pop()!
    setLive({ me: maya })
    assertEq(getTa().value, "Maya safe note", "Maya still has her note")
    activeWs!.receive({ ack: req2.raw.ack, wrong: "Connection lost", again: true })
    await wait(30)
    assertEq(getTa().value, "Maya safe note", "Late offline error for River must not touch Maya")
    assertEq(getStatus(), "", "Late offline error for River must not show error to Maya")
    setLive({ me: river })
    assertEq(getTa().value, "River offline retry", "River keeps unsent draft after offline failure")

    // Case 3: River edits textarea while send is in flight -> ack ok must NOT wipe newer text!
    flushSync(() => getBtn().click())
    await wait(20)
    const req3 = sentOrders.pop()!
    setInputValue(getTa(), "River edited while sending")
    activeWs!.receive({ ack: req3.raw.ack })
    await wait(30)
    assertEq(getTa().value, "River edited while sending", "Editing while in-flight must not be wiped by earlier ack")

    // Case 4: Revocation during in-flight send
    flushSync(() => getBtn().click())
    await wait(20)
    const req4 = sentOrders.pop()!
    setLive({ me: undefined, state: "locked", seen: false, projects: [] })
    assertEq(getTa().value, "", "Revocation immediately clears NoteComposer")
    activeWs!.receive({ ack: req4.raw.ack, wrong: "Revoked" })
    await wait(30)
    assertEq(getTa().value, "", "Late failure after revocation keeps textarea blank")
    assertEq(getStatus(), "", "Late failure after revocation must not display error banner")

    // Case 5: Private workspace solo keeps legacy key for local owner, isolated from owner2
    setLive({ me: owner })
    flushSync(() => root.render(React.createElement(NoteComposer, { projectId: "solo" })))
    setInputValue(getTa(), "Solo owner compat")
    assertEq(localStorage.getItem("text tavern solo"), "Solo owner compat", "Private workspace keeps legacy key for local owner")
    setLive({ me: owner2 })
    assertEq(getTa().value, "", "Owner2 must not see local owner's private workspace draft")
    setLive({ me: owner })
    assertEq(getTa().value, "Solo owner compat", "Switching back to local owner restores private workspace draft")

    passed++
    log.push("browser: NoteComposer isolation/stale-send/edit-in-flight/revocation/private-compat OK")
  }

  // --- TEST 3: QuestDeadline, TakeBack, TeachTry live account switching ---
  {
    localStorage.clear()
    // QuestDeadline: owner vs owner2 (including deadline-meta)
    setLive({ me: owner })
    flushSync(() => root.render(React.createElement(QuestDeadline, { q: qShared, me: owner })))
    flushSync(() => (container.querySelector(".gq-deadline-trigger") as HTMLButtonElement).click())
    const dInput = () => document.querySelector('.gq-deadline-input[name="deadline"]') as HTMLInputElement | null
    assertEq(Boolean(dInput()), true, "Deadline sheet opened for owner")
    setInputValue(dInput()!, "Friday by 4 pm")
    assertEq(localStorage.getItem("deadline-meta q-shared") !== null, true, "Owner deadline-meta saved")

    // Switch to owner2
    setLive({ me: owner2 })
    flushSync(() => root.render(React.createElement(QuestDeadline, { q: qShared, me: owner2 })))
    assertEq(dInput(), null, "Deadline sheet closed when switching to owner2")
    flushSync(() => (container.querySelector(".gq-deadline-trigger") as HTMLButtonElement).click())
    assertEq(dInput()!.value, "", "Owner2 must not see local owner's deadline draft")
    setInputValue(dInput()!, "Monday by 9 am")

    // Switch back to owner
    setLive({ me: owner })
    flushSync(() => root.render(React.createElement(QuestDeadline, { q: qShared, me: owner })))
    flushSync(() => (container.querySelector(".gq-deadline-trigger") as HTMLButtonElement).click())
    assertEq(dInput()!.value, "Friday by 4 pm", "Switching back to owner restores deadline draft")

    // TakeBack: owner vs owner2
    setLive({ me: owner })
    flushSync(() => root.render(React.createElement(TakeBack, { q: qTaken, canAct: true, tell: () => true })))
    flushSync(() => (container.querySelector('[data-answer="repair"]') as HTMLButtonElement).click())
    const tbInput = () => container.querySelector("textarea.tb-text") as HTMLTextAreaElement | null
    assertEq(Boolean(tbInput()), true, "TakeBack repair textarea opened for owner")
    setInputValue(tbInput()!, "Owner repair notes")
    assertEq(localStorage.getItem("text quest q-taken repair"), "Owner repair notes", "Local owner repair key preserved")

    setLive({ me: owner2 })
    assertEq(tbInput(), null, "Switching to owner2 must close owner's repair form when owner2 has no draft")
    flushSync(() => (container.querySelector('[data-answer="repair"]') as HTMLButtonElement).click())
    assertEq(tbInput()!.value, "", "Owner2 must not see owner's repair draft")
    setInputValue(tbInput()!, "Owner2 repair notes")

    setLive({ me: owner })
    assertEq(tbInput()!.value, "Owner repair notes", "Switching back to owner restores repair draft")

    // TeachTry: owner vs owner2 (draft + selected God)
    setLive({ me: owner })
    flushSync(() => root.render(React.createElement(TeachTry, {})))
    const teachTa = () => container.querySelector("textarea.teach-try-input") as HTMLTextAreaElement
    const teachSel = () => container.querySelector(".teach-try-god select") as HTMLSelectElement
    setInputValue(teachTa(), "Owner teach draft")
    flushSync(() => {
      teachSel().value = "solo"
      teachSel().dispatchEvent(new Event("change", { bubbles: true }))
    })
    assertEq(localStorage.getItem("text teach.try"), "Owner teach draft", "Local owner teach.try key preserved")
    assertEq(localStorage.getItem("ichor.teach.try.god"), "solo", "Local owner teach.try god key preserved")

    setLive({ me: owner2 })
    assertEq(teachTa().value, "", "Owner2 must not see local owner's teach.try draft")
    assertEq(teachSel().value !== "solo", true, "Owner2 must not inherit local owner's picked God")
    setInputValue(teachTa(), "Owner2 teach draft")

    setLive({ me: owner })
    assertEq(teachTa().value, "Owner teach draft", "Switching back to owner restores teach.try draft")
    assertEq(teachSel().value, "solo", "Switching back to owner restores teach.try picked God")

    passed++
    log.push("browser: QuestDeadline + TakeBack + TeachTry isolation & switch-back OK")
  }

  root.unmount()
  ;(window as any).__draftResult = { done: true, passed, log }
}

run().catch(err => {
  ;(window as any).__draftResult = { done: true, error: String(err?.stack || err) }
})
`)

const srv = await serveModule({ entry: entryFile, title: "Draft Privacy Check" })
try {
  const res = await runSandboxedChrome(srv.url)
  for (const line of res.log) console.log("  " + line)
  console.log(`draft-privacy part 2 (sandboxed Chrome): ${res.passed} suites passed`)
} finally {
  srv.close()
  rmSync(tmpDir, { recursive: true, force: true })
}
