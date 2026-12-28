import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Message, Quest } from "../../src/types.ts"
import type { Need } from "../../src/needs.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-adaptive-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.ICHOR_OWNER
try {
  const { get, save, newId, openStore, all } = await import("../../src/store.ts")
  const { apply, wish } = await import("../../src/god.ts")
  const { normalizeOptions, questionLayout } = await import("../../src/question-options.ts")
  const { questionVersion } = await import("../../src/web/decisions.ts")
  const { orders } = await import("../../src/orders/say.ts")
  const { view } = await import("../../src/shared.ts")
  const { openNeeds } = await import("../../src/needs.ts")
  const { decide } = await import("../../src/push.ts")
  const { testOwnerSession } = await import("../owner-fixture.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { live } = await import("../../src/auth.ts")
  await openStore()
  const { setProjectRole } = await import("../../src/access.ts")
  const owner = testOwnerSession()
  const sessions = privateTable<Record<string, unknown>>("sessions")
  function signIn(id: string) {
    const email = id + "@example.invalid", hash = newId()
    save("user", { id, name: id, email, role: "guest", at: 1 })
    sessions.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 600_000 })
    return live(hash)!
  }
  const mia = signIn("mia"), ben = signIn("ben")
  const p = save("project", {
    id: "garden", name: "Garden", url: "https://example.invalid/g", branch: "main",
    rule: "any", servers: [], push: "ask", members: [mia.id, ben.id],
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
  })
  setProjectRole(owner, p.id, ben.id, "owner", p.peopleRev ?? 0)
  const q = save("quest", { id: "flowers", project: p.id, n: 1, title: "Flowers", goal: "Choose flowers",
    state: "working", round: 1, events: [], at: 1 } as Quest)
  const labels = ["Red", "Blue", "Green", "Gold", "Plum", "Pink", "Teal", "Orange", "Lilac"]
  const options = labels.map((label, i) => ({ label, preview: "#00aa0" + i, detail: "Shade " + i }))
  const question = "Which **colours** fit?"
  let started = Date.now()
  function ask(reply = question, extra: Record<string, unknown> = {}, questChat?: string) {
    const input = wish(p, { text: "Discuss flower colours", by: owner.id, questChat })
    const run = { server: "s", thread: "t", link: "", model: "a/b", started: started++ }
    apply(p, [input], { reply, asks: true, answers: labels, options: options.toReversed(), multi: true,
      notes: [{ id: input.id.slice(-6), became: "answer" }], ...extra }, run)
    const saved = get("message", `reply-${input.id}-${run.started}`)
    assert.ok(saved)
    return saved
  }
  function needs(m: Message, member?: string) {
    return openNeeds({ projects: [p], users: all("user"), messages: [m], quests: [], member })
  }
  const saved = ask()
  const scoped = ask(question, {}, q.id)
  for (const m of [saved, scoped]) {
    assert.deepEqual(m.answers, labels)
    assert.deepEqual(m.options, options)
    assert.equal(m.multi, true)
  }
  assert.equal(view(mia, "message", scoped), undefined)
  const inbox = needs(saved)[0]!
  assert.deepEqual(inbox.answers.map(a => a.text), labels)
  assert.equal(inbox.multi, true)
  assert.deepEqual(inbox.options, options)
  assert.equal(questionLayout(options), "gallery")
  assert.equal(questionLayout(normalizeOptions([{ ...options[0] }], labels)), "list")
  // Ask the God: “Show nine Inbox layouts with a small formatted example of each.”
  const layouts = [
    ["Focus", "<blockquote><strong>Choose a title</strong><br>2 more waiting</blockquote>"],
    ["Compact", "**Title** · Lake · Today\nFont · Forest · Tomorrow"],
    ["Split", "<pre>Lake   | Title\nForest | Font</pre>"],
    ["By project", "**Lake**<br>Title · Font<br>**Forest**<br>Accent"],
    ["Cards", "<p><strong>Title</strong><br>Lake</p><p><strong>Font</strong><br>Forest</p>"],
    ["Priority", "1. **Urgent** Title\n2. Normal · Font"],
    ["Timeline", "`09:00` Title\n`10:00` Font"],
    ["Columns", "<pre>Today   Later\nTitle   Font</pre>"],
    ["Pinned", "**Pinned** · Title\n\n- Font\n- Accent"],
  ] as const
  const samples = layouts.map(([label, sample]) => ({ label, sample }))
  const answers = samples.map(o => o.label)
  const gallery = ask("Which Inbox layout?", { answers, options: samples.toReversed(), multi: false })
  assert.deepEqual(gallery.answers, answers)
  assert.deepEqual(gallery.options, samples)
  assert.deepEqual(view(ben, "message", gallery)?.options, samples)
  assert.equal(questionLayout(needs(gallery)[0]!.options!), "gallery")
  const edited = samples.map(o => o.label === "Focus" ? { ...o, sample: "**Next** · Pick a font" } : o)
  assert.notEqual(questionVersion(gallery), questionVersion({ ...gallery, options: edited }))
  const redacted = view(ben, "message", { ...gallery, options: [{ label: "Focus", sample: "**Host** 10.0.0.1" }, ...samples.slice(1)] })!
  assert.equal(redacted.options?.[0]?.sample, undefined)
  assert.equal(questionLayout(redacted.options!), "list")
  assert.equal(questionLayout(normalizeOptions(samples.slice(1), answers)), "list")
  assert.equal(questionLayout(answers.map(label => ({ label, sample: "**Same**" }))), "list")
  for (const sample of ['<button>Open</button>', '<p style="color:red">Title</p>', '<script>alert(1)</script>',
    '![pixel](//example.invalid)', '[Open](javascript:alert(1))', '<br>', 'x'.repeat(361)]) {
    const normalized = normalizeOptions([{ label: "Focus", sample }, ...samples.slice(1)], answers)
    assert.deepEqual(normalized[0], { label: "Focus" })
    assert.equal(questionLayout(normalized), "list")
  }
  const trade = labels.map(label => ({ label, pros: "Matches " + label, cons: "Less contrast" }))
  assert.equal(questionLayout(normalizeOptions(trade, labels)), "comparison")
  assert.deepEqual(normalizeOptions([null, options[0], options[0], { label: "green", detail: "Wrong" },
    { label: "Blue", preview: "url(https://example.invalid)", detail: "<button>Go</button>", pros: "x".repeat(361),
      cons: "ghp_" + "z".repeat(22) }], labels), labels.map(label => ({ label })))
  for (const text of ["Approve the release?", "Delete these files?", "Grant access?", "Spend $10?"]) {
    const protectedAsk = ask(text)
    assert.deepEqual(protectedAsk.answers, labels.slice(0, 2))
    assert.equal(protectedAsk.options, undefined)
    assert.equal(protectedAsk.multi, undefined)
  }
  assert.equal(ask(question, { requiresApproval: true }).multi, undefined)
  assert.equal(ask(question, { answers: [...labels, "Yes!"] }).answers, undefined)
  assert.equal(ask(question, { asks: false }).options, undefined)
  const single = ask(question, { multi: false })
  function notification(need: Need) {
    const now = Date.UTC(2026, 5, 10, 12)
    const result = decide({ now, needs: [need], seen: new Map([[need.key, now - 120_000]]), told: [],
      device: { id: "test", owner: true, endpoint: "https://fcm.googleapis.com/fcm/send/test", tz: "UTC",
        v: 2, visible: false, closesToday: 0,
        prefs: { needs: true, live: false, called: false, quiet: true, from: "22:00", to: "07:00" } } })
    assert.ok(result.send)
    assert.doesNotMatch(JSON.stringify(result.send.payload), /Shade|#00aa/)
    return result.send.payload.actions
  }
  assert.equal(notification(inbox), undefined)
  assert.deepEqual(notification(needs(gallery)[0]!)?.map(a => a.title), ["Focus", "Compact"])
  const buttons = notification(needs(single)[0]!)
  assert.deepEqual(buttons?.map(a => a.title), labels.slice(0, 2))
  const revised = notification(needs({ ...single, options: trade })[0]!)
  assert.notEqual(buttons?.[0]?.action, revised?.[0]?.action)
  const personal = save("message", { ...saved, id: newId(), to: mia.id, at: Date.now(),
    options: [{ ...options[0]!, detail: "Use 10.0.0.1" }, ...options.slice(1)] })
  const visible = view(mia, "message", personal)!
  assert.equal(visible.options?.[0]?.detail, undefined)
  assert.equal(visible.options?.[1]?.detail, options[1]!.detail)
  assert.equal(needs(visible, mia.id).length, 1)
  assert.equal(needs(visible, ben.id).length, 0)
  assert.equal(needs(visible).length, 0)
  // Match the pre-adaptive outbox format without adding even an empty field.
  const legacy = { ...visible, options: undefined, multi: undefined }
  const source = JSON.stringify([legacy.project, legacy.at, legacy.to, legacy.text, legacy.answers])
  let hash = 2166136261
  for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619)
  assert.equal(questionVersion(legacy), legacy.at + "/" + hash)
  const version = questionVersion(visible)
  assert.notEqual(version, questionVersion({ ...visible, multi: false }))
  assert.notEqual(version, questionVersion({ ...visible, options: options.slice(1) }))
  const send = (actor: typeof mia, target: Message, version: string, id = newId()) =>
    orders.say({ id, project: p.id, re: { message: target.id, version }, text: "Red, Lilac" }, actor)
  await assert.rejects(send(ben, personal, questionVersion(view(ben, "message", personal)!)))
  await assert.rejects(send(mia, saved, questionVersion(saved)))
  save("message", { ...personal, options })
  await assert.rejects(send(mia, personal, version))
  const changed = view(mia, "message", get("message", personal.id)!)!
  const id = newId()
  await send(mia, personal, questionVersion(changed), id)
  assert.equal(get("message", id)?.text, "Red, Lilac")
  assert.equal(get("message", id)?.conversationAnswer?.role, "member")
  await assert.rejects(send(mia, personal, questionVersion(changed)))
  const shared = ask()
  const sharedVersion = questionVersion(view(ben, "message", shared)!)
  const reply = newId()
  await send(ben, shared, sharedVersion, reply)
  assert.equal(get("message", reply)?.projectAnswerTo, shared.id)
  await assert.rejects(send(ben, shared, sharedVersion))
  console.log("Both God paths, Inbox, layouts, protected prompts, push limits, member projection and versioned delivery passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
