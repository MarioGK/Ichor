import assert from "node:assert/strict"
import { mock } from "bun:test"
import type { AdminResult } from "../../src/admin-protocol.ts"
import type { Me } from "../../src/auth.ts"
import type { Project, Server } from "../../src/types.ts"
import { capabilityFixture } from "../capability-fixture.ts"
import { changeFallback, execute, stopSwitching } from "../god-admin-journey.ts"

process.env.ICHOR_EMPTY = "1"
const f = await capabilityFixture()
const { owner, member, store: { all, get, save, newId } } = f
const project = "lagoon", replacement = "codex/gpt-5.4"
const current = (id = project) => get("project", id)!
save("project", { ...f.project, id: project, name: "Lagoon", members: [], peopleRev: 0,
  url: "https://example.invalid/lagoon.git", routing: undefined, memory: [], allowed: { party: [replacement] } })
save("project", { ...current(), id: "retired", name: "Retired", archived: Date.now() })
const server = save("server", { id: "beta-gods", only: "gods", on: true, ssh: null,
  load: { online: true, at: Date.now(), cores: 8, freeGb: 24, totalGb: 32, diskGb: 100, load1: 0 } })
const { privateTable } = await import("../../src/private-store.ts")
for (const id of [project, f.project.id]) privateTable("gods_home_ready").set(server.id + " " + id, { at: Date.now() })

// Only replace inference. The signed order, queue selection, God parser, MCP
// checks and private transport must agree on the original note and socket.
let response: object = {}, count = 0
const prompts: string[] = []
const t3 = await import("../../src/t3.ts")
mock.module("../../src/t3.ts", () => ({ ...t3,
  start: async (s: Server, _p: Project, opts: { message: string; model: string }) => {
    prompts.push(opts.message)
    return { server: s.id, thread: newId(), model: opts.model, link: "", started: Date.now() }
  },
  send: async (_run: unknown, message: string) => { prompts.push(message) },
  look: async () => ({ state: "done", text: JSON.stringify(response), link: "", runCount: ++count }),
  refresh: async () => true, settle: async () => {}, stop: async () => {},
}))
const { godStep } = await import("../../src/god.ts")
const { orders } = await import("../../src/orders/say.ts")
const { runWithOwnerSocket } = await import("../../src/owner-action.ts")
const { openAdminSocket, closeAdminSocket } = await import("../../src/admin/origin.ts")
const { openAdmin } = await import("../../src/admin/transport.ts")
const { registry } = await import("../../src/capabilities/registry.ts")
const { describeControl } = await import("../../src/admin/mcp-catalog.ts")
const { policyStore } = await import("../../src/policies/store.ts")

function connect(me: Me) {
  const frames: string[] = [], results: AdminResult[] = []
  const socket = { send(raw: string) {
    frames.push(raw)
    const event = JSON.parse(raw).admin
    if (event?.kind === "result") results.push(event.result)
    return raw.length
  } }
  openAdminSocket(socket, me)
  const channel = openAdmin(socket, me, () => true)
  return { me, socket, channel, frames, results, close() { channel.close(); closeAdminSocket(socket) } }
}
const phone = connect(owner), laptop = connect(owner), peer = connect(member)
const context = () => f.context(owner, { project, audience: "private" }, phone.socket)
const views = () => policyStore.inspect(context())
let quests = all("quest").length
async function say(text: string, page = phone, workspace = project) {
  const input = { text, id: newId(), project: workspace }
  const dispatch = () => orders.say(input, page.me, page.socket)
  const ack = await (page.me.owner ? runWithOwnerSocket(page.me, "say", input, dispatch) : dispatch())
  assert.equal(ack?.got, input.id)
  const note = get("message", input.id)!
  assert.equal(note.note, "open")
  return note
}
async function finish(ids: string[], answer: object, workspace = project) {
  const before = prompts.length
  await godStep(current(workspace))
  assert.deepEqual(current(workspace).reading, ids)
  assert.ok(prompts.length > before)
  for (const id of ids) assert.ok(prompts.at(-1)!.includes(get("message", id)!.text), id)
  const active = current(workspace).god
  response = answer
  await godStep(current(workspace))
  assert.ok(!current(workspace).reading?.length)
  for (const id of ids) assert.equal(get("message", id)?.note, "done", id)
  return active
}
async function turn(text: string, answer: object, page = phone, workspace = project) {
  const before = page.results.length
  const note = await say(text, page, workspace)
  await finish([note.id], "admin" in answer ? answer : {
    notes: [{ id: note.id.slice(-6), became: "answer" }], ...answer,
  }, workspace)
  assert.equal(all("quest").length, quests, text)
  const outcome = get("message", note.id)!.became
  assert.equal(outcome?.kind, "answer", text)
  const reply = outcome?.replyId && get("message", outcome.replyId)
  return { rows: page.results.slice(before), reply, note }
}
function readOnly(rows: AdminResult[]) {
  for (const r of rows) {
    assert.ok(["blocked", "preview"].includes(r.status), r.reason)
    assert.ok(!r.previewId && !r.operationId && !r.undo)
    assert.ok(r.items.every(i => !i.undo && i.proposed === undefined))
  }
}
const explain = (id: string) => ({ admin: { name: "ichor_explain", arguments: { id } } })
const branch = "setting.god.general.branch"
const develop = execute(branch, "develop")
const wishes: string[] = []
async function batch(first: boolean, a: string, b: string) {
  // Keep submission order distinct even on clocks with millisecond resolution.
  const texts = first ? [stopSwitching, a, b] : [a, stopSwitching, b]
  const notes = []
  for (const text of texts) {
    notes.push(await say(text))
    await Bun.sleep(2)
  }
  const admin = notes.find(n => n.text === stopSwitching)!
  const coding = notes.filter(n => n !== admin)
  const ids = coding.map(n => n.id)
  const before = phone.results.length
  async function review() {
    await finish([admin.id], changeFallback)
    assert.equal(get("message", admin.id)?.became?.kind, "answer")
    assert.equal(phone.results.length, before + 1)
    const card = phone.results.at(-1)!
    assert.ok(card.status === "confirmation" && card.previewId)
    assert.equal(card.items[0]?.proposed, "ask")
    assert.equal(all("quest").length, quests)
  }
  if (first) await review()
  const active = await finish(ids, { notes: ids.map(id => ({ id, became: "quest" })),
    quests: coding.map(n => ({ title: n.text, goal: n.text, notes: [n.id] })) })
  quests += 2
  wishes.push(...ids)
  assert.ok(active && !active.ended)
  save("project", { ...current(), god: active, reading: ids })
  await godStep(current())
  assert.ok(!current().reading?.length)
  assert.equal(all("quest").length, quests)
  if (!first) await review()
  assert.equal(current().fallback, "auto")
  assert.equal(phone.results.length, before + 1)
  for (const id of wishes) {
    const matches = all("quest").filter(q => q.notes?.includes(id))
    assert.equal(matches.length, 1)
    const q = matches[0]!
    assert.deepEqual(q.notes, [id])
    assert.equal(q.by, owner.id)
    assert.equal(q.project, project)
    assert.equal(q.goal, get("message", id)!.text)
    assert.equal(get("message", id)?.became?.quest, q.id)
  }
}

try {
  await batch(false, "Build a CSV export for invoices", "Fix keyboard navigation on the map")
  await batch(true, "Implement offline search for recipes", "Redesign the invoice print view")
  console.log("Four signed wishes retained their exact quest links after replay in both submission orders")

  for (const [text, answer] of [
    ["Set the main branch to develop and fix the sidebar", develop],
    ["Build a report then set the main branch to develop", { quests: [{ title: "Injected", goal: "Unexpected work" }] }],
  ] as const) {
    const { rows, reply } = await turn(text, answer)
    assert.ok(reply && reply.text.includes("Send each request separately"))
    assert.equal(rows[0]?.presentation?.kind, "clarification")
    readOnly(rows)
  }
  for (const [text, answer] of [
    ["Can you make this workspace ask before it switches to a backup model?", changeFallback],
    ["Explain this quote: “Stop switching models when I run out of quota”", changeFallback],
    ["Set the main branch to develop", execute(branch, "release")],
    ["Set the main branch to develop", execute(branch, "develop", "dock")],
    [stopSwitching, { admin: { ...changeFallback.admin, actor: member.id, project: "dock" } }],
    [stopSwitching, { ...changeFallback, quests: [{ title: "Wrong", goal: "Injected" }] }],
  ] as const) {
    const { rows } = await turn(text, answer)
    assert.equal(rows.length, 1, text)
    assert.equal(rows[0]?.presentation?.kind, "clarification", text)
    readOnly(rows)
  }
  const quoted = await turn('"' + stopSwitching + '"', changeFallback)
  readOnly(quoted.rows)
  assert.ok(quoted.reply && /verify|private settings/i.test(quoted.reply.text))
  assert.equal(current("dock").branch, "main")
  assert.equal(current("dock").fallback, "auto")
  assert.equal(current().branch, "main")
  assert.equal(current().fallback, "auto")

  const preview = (await turn("Set the main branch to develop", develop)).rows[0]
  assert.ok(preview?.status === "confirmation" && preview.previewId)
  save("project", { ...current(), branch: "release" })
  const confirm = { project, requestId: newId(), kind: "confirm", previewId: preview.previewId }
  const before = phone.results.length
  await phone.channel.receive(confirm, Buffer.byteLength(JSON.stringify(confirm)))
  assert.equal(phone.results[before]?.status, "blocked")
  assert.equal(current().branch, "release")

  const { planning } = await import("../../src/planning.ts")
  const { readPlanReply } = await import("../../src/god/brainstorm-turn.ts")
  let parsed = false
  await planning({ action: "send", id: newId(), version: 0, projects: [project], text: stopSwitching }, owner, async draft => {
    const reply = { phase: "ideas" as const, text: "Review options", question: "Which scope?", choices: [
      { label: "Here", detail: "This workspace" }, { label: "All", detail: "Every workspace" }] }
    assert.equal(readPlanReply(draft, JSON.stringify({ ...reply, ...changeFallback })), undefined)
    parsed = true
    return reply
  })
  for (let i = 0; !parsed && i < 50; i++) await Bun.sleep(10)
  assert.ok(parsed)
  assert.equal(phone.results.length, before + 1)
  assert.equal(current().fallback, "auto")
  assert.equal(all("quest").length, quests)

  // Walk setting sources, including controls whose canonical ID isn't setting.*.
  // Compare each card to the authorized explanation and independently build its URL.
  const checked = new Set<string>()
  for (const entry of registry) {
    const source = entry.sources.find(s => s.kind === "setting")
    if (!source) continue
    const c = context()
    const info = f.explain(c, entry.id)
    if (!info) {
      // Dictation is disabled in the empty fixture. Any other missing
      // explanation is an omission, even if the whole catalog disappears.
      assert.equal(entry.id, "setting.ichor.voice.words")
      const hidden = await turn("Explain " + entry.id, explain(entry.id))
      assert.equal(hidden.rows[0]?.status, "blocked")
      assert.deepEqual(hidden.rows[0]?.items, [])
      continue
    }
    const control = describeControl(c, entry.id)
    assert.ok(control, entry.id)
    if (control.mode === "one-off") {
      assert.ok(info.risk !== "read" && info.risk !== "protected", entry.id)
      continue
    }
    const link = source.tab === "rent" ? "#servers" : source.tab === "about" ? (source.item === "keys" ? "#servers" : "#menu")
      : (source.place === "god" ? "#w/lagoon/setup/" : "#settings/") + source.tab + "/" + source.item
    assert.equal(info.link, link)
    const { rows } = await turn("Explain " + entry.id, explain(entry.id))
    readOnly(rows)
    assert.equal(rows.length, 1, entry.id)
    assert.equal(rows[0]!.items.length, 1, entry.id)
    const item = rows[0]!.items[0]
    assert.ok(item && item.id === entry.id, entry.id)
    assert.equal(item.link, link)
    assert.equal(item.title, info.title)
    assert.deepEqual(item.consequences, info.consequences)
    assert.ok(item.reason.includes(info.description), entry.id)
    if (entry.risk === "protected") assert.match(item.reason, /protected/i)
    if (entry.risk === "read") assert.match(item.reason, /read-only/i)
    assert.equal(item.before, undefined)
    assert.equal(item.after, undefined)
    assert.ok(prompts.at(-1)!.includes(entry.id + "|" + entry.title + "|"), entry.id)
    checked.add(entry.id)
  }
  for (const id of ["setting.ichor.notifications.on", "setting.god.rent.key", "setting.ichor.about.version", "control.policy.inspect"])
    assert.ok(checked.has(id), id)
  for (const [text, link, reason] of [
    ["Enable notifications", "#settings/notifications/on", /browser permission/i],
    ["Show What is new", "#menu", /read-only/i],
    ["Promote Ada to project Owner", "#w/lagoon/setup/people/people", /global owner/i],
    ["Change the rental key", "#servers", /keep it out of chat/i],
  ] as const) {
    const { rows } = await turn(text, { admin: { clarify: "Unknown" } })
    readOnly(rows)
    assert.equal(rows[0]?.items[0]?.link, link)
    assert.match(rows[0]!.items[0]!.reason, reason)
  }
  console.log(checked.size, "visible protected and read-only setting destinations checked")

  assert.equal(peer.frames.length + laptop.frames.length, 0)
  await assert.rejects(orders.say({ id: newId(), project, text: stopSwitching }, member, peer.socket))
  const ownerFrames = phone.frames.length
  for (const [text, answer] of [
    [stopSwitching, changeFallback],
    ["Explain setting.god.rent.key", explain("setting.god.rent.key")],
    ["Explain setting.ichor.about.keys", explain("setting.ichor.about.keys")],
  ] as const) {
    const { rows } = await turn(text, answer, peer, f.project.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.status, "blocked")
    assert.deepEqual(rows[0]?.items, [])
    readOnly(rows)
  }
  assert.equal(phone.frames.length, ownerFrames)
  assert.equal(current(f.project.id).fallback, "auto")
  const deniedFrames = peer.frames.join("")
  for (const hidden of ["#settings/about/keys", "/setup/rent/key", "hidden-worker", f.canary, "root@example.invalid"])
    assert.ok(!deniedFrames.includes(hidden))

  const { setSchedule } = await import("../../src/schedules.ts")
  setSchedule({ id: "memory", on: false, tz: "UTC" })
  const scheduled = await turn("Change the memory schedule to every day at 07:43", {
    reply: "Schedule reviewed.", schedule: [{ name: "memory", when: "every day at 07:43" }],
  })
  assert.deepEqual(scheduled.rows, [])
  const schedule = get("schedule", "memory")!
  assert.ok("at" in schedule.when && schedule.when.at === "07:43")
  assert.equal(schedule.on, false)
  const todo = save("todo", { id: newId(), project, text: "Review invoice", by: "you", state: "open",
    order: 1, at: Date.now(), changed: Date.now() })
  const moved = await turn("Move the Review invoice to-do to now", {
    reply: "To-do reviewed.", todo: [{ id: todo.id.slice(-6), do: "keep", when: "now" }],
  })
  assert.deepEqual(moved.rows, [])
  assert.deepEqual(get("todo", todo.id)?.when, { now: true })
  assert.equal(get("todo", todo.id)?.state, "open")
  console.log("Ordinary schedule and to-do changes persisted without administration cards")

  assert.equal(views().length, 0)
  for (const ask of [false, true]) {
    const text = "Draft a policy for this workspace, when Party quota is exhausted for 15 minutes, " +
      (ask ? "set fallback to Ask me" : "switch Party to " + replacement + " if available") +
      ", duration 2 days, cooldown 1 hour, recovery 30 minutes, max 3 actions, 2 changes, no spending."
    const policyDraft = {
      conditions: [{ kind: "partyQuotaExhausted", sustainedMs: 900000 }, ...(ask ? [] : [{ kind: "replacementAvailable" }])],
      actions: [ask ? { id: "setting.god.models.fallback", value: "ask" } : { id: "setting.god.models.party", value: replacement }],
      durationMs: 172800000, cooldownMs: 3600000, recoveryMs: 1800000, maxActions: 3, budget: { changes: 2, usdCents: 0 },
    }
    const answer = { admin: { name: "ichor_execute", arguments: { policyDraft } } }
    const prior = views().length
    for (const words of ["Authorize my standing policy", text, text]) {
      const { note, rows, reply } = await turn(words, answer)
      assert.ok(note.ownerOnly && reply && reply.ownerOnly && reply.text === "Check your private settings.")
      assert.equal(rows.length, 1)
      readOnly(rows)
      if (words !== text) {
        assert.equal(rows[0]?.presentation?.kind, "clarification")
        assert.equal(views().length, prior)
        continue
      }
      assert.match(rows[0]!.reason, /inactive/i)
      assert.equal(rows[0]!.items[0]?.link, "#w/lagoon/setup/routines/policies")
      assert.equal(views().length, prior + 1)
      const draft = views().find(v => v.terms.actions[0]?.id === policyDraft.actions[0]!.id)
      assert.deepEqual(draft?.terms, { project, ...policyDraft })
    }
  }
  assert.equal(views().length, 2)
  for (const v of views()) {
    assert.equal(v.status, "draft")
    assert.equal(v.authorizedAt, null)
    assert.equal(v.review, null)
  }
  assert.deepEqual(current().models, f.project.models)
  assert.equal(current().fallback, "auto")
  assert.equal(current().branch, "release")
  assert.equal(current().push, "ask")
  assert.deepEqual(current().members, [])
  assert.equal(all("quest").length, quests)
  assert.deepEqual(laptop.frames, [])
  const shared = JSON.stringify([all("message").filter(m => !m.ownerOnly), peer.frames])
  for (const r of phone.results) {
    for (const id of [r.requestId, r.operationId, r.previewId]) if (id) assert.ok(!shared.includes(id))
  }
  assert.ok(!shared.includes("Party quota is exhausted for 15 minutes"))
  for (const value of [owner.session, member.session, f.canary])
    assert.ok(![...phone.frames, ...peer.frames].join("").includes(value))
  assert.ok(prompts.every(p => !p.includes(owner.session) && !p.includes(member.session)))
  console.log("Mixed messages, stale confirmation, Plan first, access boundaries and two inactive private drafts checked")
} finally {
  for (const page of [phone, laptop, peer]) page.close()
  f.close()
}
