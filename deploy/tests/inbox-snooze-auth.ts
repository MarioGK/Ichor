import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { Message, Quest, Question, User } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-snooze-auth-")
process.env.ICHOR_HOME = home
process.env.ICHOR_OWNER = "owner@example.invalid"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { ORDERS } = await import("../../src/rights.ts")
  assert.deepEqual(Reflect.get(ORDERS, "inbox.snooze"), {
    who: "projectOwner", of: "project", fields: ["project", "key", "at", "trigger"],
  })
  const { all, get, save, newId } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { live, openKey, openTry, session } = await import("../../src/auth.ts")
  const { setProjectRole } = await import("../../src/access.ts")
  const { allow } = await import("../../src/allow.ts")
  const { orders } = await import("../../src/orders/inbox-snooze.ts")
  const { personalSnoozes } = await import("../../src/inbox-snooze-store.ts")
  const { snoozeFor } = await import("../../src/inbox-snooze.ts")
  const { openNeeds } = await import("../../src/needs.ts")
  const at = Date.now() - 10_000
  const sessions = privateTable("sessions")
  function signIn(id: string) {
    const hash = newId(), email = id + "@example.invalid"
    save("user", { id, email, name: id, at, role: "guest", godCaptionStyle: "fold", feast: 0, looked: { bay: 0 } })
    sessions.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 120_000 })
    return live(hash)!
  }
  const cookieMe = (cookie: string) => session(new Request("https://example.invalid", { headers: { cookie: cookie.split(";")[0]! } }))!
  const login = () => cookieMe(openKey(readFileSync(home + "/key", "utf8").trim())!)
  const owner = login(), sam = signIn("sam"), pat = signIn("pat")
  const account = (me: Me): User => get("user", me.id)!
  save("user", { ...account(owner), godCaptionStyle: "flag", feast: 0, looked: { bay: 0 }, inboxPriority: { bay: 2 } })
  const devices = privateTable("push_devices")
  devices.set("phone", { id: "phone", user: sam.id, session: sam.session,
    prefs: JSON.stringify({ needs: false, live: false, called: false, quiet: false, from: "21:00", to: "08:00" }) })
  const bay = save("project", { id: "bay", name: "Bay", url: "https://example.invalid", branch: "main", rule: "any",
    servers: [], push: "ask", members: ["sam", "pat"], models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" } })
  setProjectRole(owner, bay.id, sam.id, "owner", 0)
  save("project", { ...bay, id: "lake" })
  const ask: Question = { id: "decision", n: 1, at, who: "leader", server: "fixture", thread: "fixture",
    parts: [{ text: "Which layout?", choices: ["One", "Two"] }], kind: "asked", state: "open", about: "other" }
  const quest: Quest = { id: "launch", project: "bay", n: 1, title: "Launch", goal: "Deliver", state: "push?", round: 1, at,
    questions: [ask, { ...ask, id: "old", state: "answered", answer: "Two" }] }
  save("quest", quest)
  save("quest", { ...quest, id: "blocked", n: 2, state: "paused", behind: [1], questions: [] })
  save("quest", { ...quest, project: "lake", id: "other" })
  const god: Message = { id: "prompt", project: "bay", from: "god", asks: true, text: "Which colour?", at }
  save("message", god)
  save("message", { ...god, id: "hidden", ownerOnly: true })
  save("message", { ...god, id: "direct", to: pat.id })
  save("message", { ...god, id: "wake", wake: { quest: quest.id, n: 1 } })
  const trigger = { kind: "time", until: Date.now() + 600_000 } as const
  const q = { project: "bay", key: "launch:question:decision", at, trigger }
  const g = { ...q, key: "ask:prompt" }
  const send = (me: Me, x: Record<string, unknown>) => orders["inbox.snooze"](x, me)
  const deny = (me: Me, x: Record<string, unknown>) => {
    const before = structuredClone(all("user"))
    assert.throws(() => send(me, x), JSON.stringify(x))
    assert.deepEqual(all("user"), before)
  }
  const shared = () => [all("project"), all("quest"), all("message"), account(pat), devices.entries(), privateTable("owner_receipts").entries()]
  const before = structuredClone(shared()), original = structuredClone(account(sam))
  allow(sam, "inbox.snooze", q)
  assert.throws(() => allow(pat, "inbox.snooze", q))
  deny(pat, q)
  deny(cookieMe(openTry().cookie), q)
  deny({ ...sam, session: owner.session }, q)
  deny({ ...sam, owner: true }, q)
  deny(sam, { ...q, project: "lake", key: "other:question:decision" })
  deny(owner, { ...q, project: "lake" })
  deny(owner, { ...q, user: sam.id })
  for (const key of ["ask:direct", "ask:hidden", "ask:wake", "launch:question:old", "launch:ready::" + at, ""])
    deny(sam, { ...q, key })
  deny(owner, { ...g, key: "ask:direct" })
  send(sam, q)
  const once = account(sam)
  send(sam, q)
  assert.equal(account(sam), once)
  assert.deepEqual(once, { ...original, inboxSnoozes: [q] })
  assert.deepEqual(personalSnoozes(owner, once), {})
  deny(sam, { project: q.project, key: q.key, at })
  for (const bad of [undefined, false, [], {}, { kind: "quest", quest: 1 }, { ...trigger, extra: true },
    ...[at, Date.now(), trigger.until + 0.5, Number.MAX_SAFE_INTEGER, NaN, Infinity, String(trigger.until)].map(until => ({ kind: "time", until }))])
    deny(sam, { ...q, trigger: bad })
  send(sam, g)
  const later = { ...q, trigger: { ...trigger, until: trigger.until + 1 } }
  send(sam, later)
  assert.deepEqual(account(sam).inboxSnoozes, [later, g])
  const need = openNeeds({ projects: [bay], users: all("user"), quests: [], messages: [god] })[0]!
  assert.equal(snoozeFor(need, [g], trigger.until - 1), g)
  assert.equal(snoozeFor(need, [g], trigger.until), undefined)
  assert.deepEqual(personalSnoozes(sam, account(sam), trigger.until).inboxSnoozes, [later])
  for (const diff of [{ at: at + 1 }, { project: "lake" }, { key: "ask:other" }])
    assert.equal(snoozeFor(need, [{ ...g, ...diff }], at), undefined)
  send(sam, { ...q, trigger: null })
  send(sam, { ...q, trigger: null })
  assert.deepEqual(account(sam), { ...original, inboxSnoozes: [g] })
  send(owner, q)
  const saved = structuredClone(account(owner))
  assert.deepEqual(account(login()), { ...saved, seen: account(owner).seen })
  assert.deepEqual(account(sam), { ...original, inboxSnoozes: [g] })
  assert.deepEqual(shared(), before)
  console.log("Duplicate, reschedule, explicit null, sign-in, privacy, expiry, blockers, approvals and disabled notifications passed")

  send(sam, q)
  save("message", { project: "bay", id: "answer", from: "you", by: owner.id, at: at + 1, text: "Blue",
    re: { message: god.id, from: "god", text: god.text } })
  for (let i = 0; i < 600; i++) save("message", { ...god, id: "later-" + i, at: at + 2 + i, asks: false })
  assert.deepEqual(personalSnoozes(sam, account(sam)).inboxSnoozes, [q])
  for (const value of [trigger, null]) {
    deny(sam, { ...g, trigger: value })
    deny(sam, { ...q, at: at + 1, trigger: value })
    for (const questions of [[ask, ask], [{ ...ask, at: at + 1 }], [{ ...ask, state: "answered" as const, answer: "One" }]]) {
      save("quest", { ...quest, questions })
      deny(sam, { ...q, trigger: value })
      assert.deepEqual(personalSnoozes(sam, account(sam)).inboxSnoozes, [])
    }
    save("quest", quest)
  }
  save("project", { ...bay, archived: at })
  deny(owner, q)
  deny(sam, { ...q, trigger: null })
  save("project", bay)
  setProjectRole(owner, bay.id, sam.id, "member", get("project", bay.id)!.peopleRev!)
  assert.deepEqual(personalSnoozes(sam, account(sam)).inboxSnoozes, [])
  deny(sam, q)
  deny(sam, { ...q, trigger: null })
  assert.deepEqual(personalSnoozes(owner, account(owner)).inboxSnoozes, [q])
  sessions.del(owner.session)
  assert.deepEqual(personalSnoozes(owner, account(owner)).inboxSnoozes, [])
  deny(owner, q)
  assert.deepEqual(devices.entries(), before[4])
  console.log("Stale, ambiguous, settled, archived, revoked and signed-out requests rejected without account changes")
} finally {
  rmSync(home, { recursive: true, force: true })
}
