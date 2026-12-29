/** The live worker must be able to receive an answer before it becomes binding. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import type { KeptTask } from "../../src/engine/kept.ts"
import type { RunTurn } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-flash-input-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
process.env.ICHOR_EMPTY = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.SPEECH
delete process.env.SPEECH_FILE

try {
  const { get, save } = await import("../../src/store.ts")
  const { add } = await import("../../src/quests.ts")
  const ask = await import("../../src/ask.ts")
  const { ownerAnswer, ownerWish, testOwnerSession } = await import("../owner-fixture.ts")
  const oa = await import("../../src/owner-action.ts")
  ask.setAnswerHandler(undefined)
  const me = testOwnerSession()
  const at = Date.now(), flash = FLASH_ANGEL + ":high", other = "antigravity/gemini-4-neon"
  const p = save("project", { id: "shop", name: "Shop", url: "https://example.invalid/shop", branch: "main",
    rule: "any", servers: [], push: "ask", models: { ...BALANCED, party: other } })
  save("server", { id: "work", on: true, ssh: null, load: { online: true, at, cores: 4, freeGb: 8, totalGb: 16, load1: 0 } })
  const voice = save("media", { id: "voice", name: "note.wav", type: "audio/wav", kind: "sound", voice: true,
    size: 800, words: "Include pickup hours", by: me.id, project: p.id, at })
  const image = save("media", { id: "photo", name: "hours.png", type: "image/png", kind: "picture",
    size: 800, by: me.id, project: p.id, at })
  const pending = save("media", { ...voice, id: "pending", hearing: at })
  const foreign = save("media", { ...voice, id: "foreign", project: "another" })
  let serial = 0
  function fixture(opts: { paused?: boolean; merge?: boolean; model?: string; check?: boolean } = {}) {
    const id = "q" + ++serial
    const q = save("quest", { id, n: serial, title: "Shop", goal: "Report layout", project: p.id, round: 1, at,
      ...(opts.paused ? { state: "paused" as const, before: "working" as const } : { state: "working" as const }) })
    const run = { server: "work", thread: "worker-" + id, model: opts.model ?? flash, started: at, link: "test", heard: 0 }
    const t: KeptTask = { id: id + "-1", quest: id, title: "Inventory", brief: "Inventory", n: 1, role: "builder", files: [],
      after: [], state: "running", tries: 1, ...(opts.check ? { check: run } : { run }), ...(opts.merge && { merge: {} }) }
    save("task", t)
    return { q, t, run }
  }
  const question = (opts?: Parameters<typeof fixture>[0]) => {
    const { q, run } = fixture(opts)
    return ask.recordQuestion(q, { who: opts?.check ? "check" : "task", task: 1, run, kind: "asked", about: "other",
      parts: [{ text: "Which format?", choices: [] }] })
  }
  const reason = /text or complete voice transcripts/i
  for (const media of [[image.id], [voice.id, image.id], [pending.id], [foreign.id], ["missing"]]) {
    const { quest: q, question: x } = question({ paused: media[0] === pending.id })
    const note = ownerWish(p, { text: "Table", media })
    const res = ask.answerQuestion(q.id, x.id, note.text, "owner", undefined, note.id)
    assert.equal(res.ok, false, "An undeliverable answer must leave the question open")
    assert.match(res.why!, reason)
    assert.deepEqual(get("quest", q.id), q)
    assert.deepEqual(get("message", note.id)?.media, media)
    assert.equal(oa.ownerAnswerSourceId(q.id, x.id), undefined)
    assert.equal(ownerAnswer(q.id, x.id, "Table").ok, true)
    assert.equal(get("quest", q.id)?.state, q.state)
  }
  console.log("Incompatible, mixed, pending, foreign and missing media leave the original question open; text retry succeeds.")
  {
    const { quest: q, question: x } = question()
    const draft = { id: "draft", text: "Table", re: { message: "ask-" + x.id, from: "god" as const, text: "Which format?" } }
    assert.throws(() => ownerWish(p, { ...draft, media: [image.id] }), reason)
    assert.equal(get("message", draft.id), undefined)
    const note = ownerWish(p, { ...draft, media: [voice.id] })
    assert.equal(ask.answerQuestion(q.id, x.id, note.text, "owner", undefined, note.id).ok, true)
    assert.equal(oa.ownerAnswerSourceId(q.id, x.id), note.id)
  }
  for (const opts of [{ model: other }, { merge: true }, { check: true }]) {
    const { quest: q, question: x } = question(opts)
    const note = ownerWish(p, { text: "Table", media: [image.id] })
    assert.equal(ask.answerQuestion(q.id, x.id, note.text, "owner", undefined, note.id).ok, true)
  }
  console.log("Draft ID can be reused with a complete transcript. Other models, merges and checks keep their own transport.")
  for (const paused of [false, true]) {
    const { q, t } = fixture({ paused })
    assert.throws(() => add(q, "More detail", [image.id]), reason)
    assert.deepEqual(get("quest", q.id), q)
    assert.deepEqual(get("task", t.id), t)
    if (paused) assert.deepEqual(add(q, "More detail", [voice.id]).media, [voice.id])
  }
  console.log("Rejected additions leave running and paused tasks untouched. Complete voice notes can still be added.")
  {
    const { q, t, run } = fixture()
    save("task", { ...t, id: q.id + "-2", n: 2, title: "Typography", brief: "Typography",
      run: { ...run, thread: run.thread + "-2", model: other } })
    assert.throws(() => add(q, "Inventory", [image.id]), reason)
    assert.deepEqual(add(q, "Typography", [image.id]).media, [image.id])
    assert.equal(get("task", t.id)?.run?.heard, 1)
    const { q: next, t: active } = fixture()
    save("task", { ...active, id: next.id + "-2", n: 2, title: "Typography", brief: "Typography",
      run: { ...active.run!, thread: active.run!.thread + "-2", model: other } })
    const queued = save("quest", { ...next, words: ["Still waiting"] })
    assert.throws(() => add(queued, "Typography", [image.id]), reason)
  }
  console.log("An unrelated Flash worker permits another worker's picture only when no earlier instruction is queued.")
  {
    const ids = Array.from({ length: 10 }, (_, i) => save("media", { ...voice, id: "voice-" + i }).id)
    for (const first of ["answer", "addition"]) {
      const { quest: q, question: x } = question({ paused: true })
      const note = ownerWish(p, { text: "Table", media: [voice.id] })
      const answer = () => ask.answerQuestion(q.id, x.id, note.text, "owner", undefined, note.id)
      if (first === "answer") {
        assert.equal(answer().ok, true)
        assert.throws(() => add(q, "More detail", ids), reason)
        assert.equal(get("quest", q.id)?.media, undefined)
      } else {
        add(q, "More detail", ids)
        assert.match(answer().why!, reason)
        const duplicate = ownerWish(p, { text: "Table", media: [ids[0]!] })
        assert.equal(ask.answerQuestion(q.id, x.id, duplicate.text, "owner", undefined, duplicate.id).ok, true)
      }
    }
  }
  console.log("Answer and steering media share the next turn's ten-file limit in either order, with duplicate IDs counted once.")
  {
    const { q, run } = fixture()
    const ev = await import("../../src/answer-evidence.ts")
    const { orders } = await import("../../src/orders/memory.ts")
    const text = ev.formatOwnerRule({ scope: "project:" + p.id, answer: "List" })
    oa.runWithOwnerSocket(me, "memory.add", { project: p.id, text }, () => orders["memory.add"]({ project: p.id, text }))
    const { question: x } = ask.recordQuestion(q, { who: "task", task: 1, run,
      parts: [{ text: ev.REPORT_LAYOUT_QUESTION, choices: [...ev.REPORT_LAYOUT_CHOICES] }],
      about: "other", kind: "asked", atRunCount: 1, repeatEligible: true })
    assert(x.repeat)
    assert(ask.markQuestionSent(q.id, x.id))
    const reply = { id: "correction", text: "Table", re: { message: "settled-" + x.id, from: "god" as const, text: "Answered" } }
    const prior = get("quest", q.id)
    assert.throws(() => ownerWish(p, { ...reply, media: [image.id] }), reason)
    assert.equal(get("message", reply.id), undefined)
    assert.deepEqual(get("quest", q.id), prior)
    ownerWish(p, reply)
    assert.equal(get("quest", q.id)?.questions?.[0]?.correction?.note, reply.id)
  }
  console.log("A rejected correction preserves the sent answer; a text retry queues exactly one correction.")
  {
    const { q, run } = fixture()
    const { applyQuestChat } = await import("../../src/god/apply-quest-chat.ts")
    const { fallbackAbout } = await import("../../src/god/notes.ts")
    const m = ownerWish(p, { text: "Add pickup hours", media: [image.id], questChat: q.id })
    const turn: RunTurn = { started: at, notes: [m.id], done: {}, refused: [], saveRetries: 0, reads: 0 }
    const result = applyQuestChat(p, [m], { notes: [{ id: m.id, became: "steer", quest: q.n }] }, run, turn)
    assert.equal(result.unhandled, false)
    assert.equal(turn.done.steers, undefined)
    assert.equal(get("message", m.id)?.became?.kind, "answer")
    assert.match(get("message", "reply-" + m.id + "-" + at)?.text!, reason)
    const fallback = ownerWish(p, { text: "Add pickup hours", media: [image.id], about: q.id })
    assert(fallbackAbout(p, fallback))
    assert.equal(get("message", fallback.id)?.became?.kind, "answer")
    assert.match(get("message", "reply-" + fallback.id + "-" + fallback.at)?.text!, reason)
    assert.deepEqual(get("quest", q.id), q)
  }
  console.log("Quest Chat and timed-out requests report the refusal without claiming the quest changed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
