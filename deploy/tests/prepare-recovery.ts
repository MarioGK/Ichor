/** A slow queue with no agent is never a request for the owner's input. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { Quest, QuestHelpCase } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-prepare-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_DEV = process.env.ICHOR_TEST = process.env.ICHOR_EMPTY = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.ICHOR_OWNER
try {
  const { all, save, get } = await import("../../src/store.ts")
  await import("../../src/quests.ts")
  const stuck = await import("../../src/stuck.ts")
  const { openNeeds } = await import("../../src/needs.ts")
  const now = Date.now(), since = now - 95 * 60_000
  const p = save("project", { id: "a", name: "Checkout", url: "/none", servers: [], branch: "main", rule: "any", push: "alone",
    models: { god: "", party: "x/y", leader: "x/y", judge: "x/y", helper: "x/y" } })
  const prep: QuestHelpCase = { key: "prepare:" + since, what: "slow", step: "prepare", since, line: "usual here: 10 seconds, from 30 runs" }
  let n = 100
  const make = (extra: Partial<Quest> = {}) => save("quest", {
    id: "t" + ++n, project: p.id, n, title: "Check out", goal: "Review delivery", at: since, round: 1,
    state: "pushing", events: [{ what: "step", step: "branch", at: since }], ...extra,
  } satisfies Quest)
  const read = (q: Quest) => get("quest", q.id)!
  const tick = () => { stuck.resetSlowWatch(); stuck.slowWatchTick(() => assert.fail("idle checks cannot dispatch a worker")) }
  const legacy = () => {
    const q = make({ help: { n: 4, case: prep, state: "looking", reasons: [], total: 2 } })
    const note = save("message", { id: stuck.wakeNoteId(q.id, 4), project: p.id, at: since + 1000, text: "Check preparation",
      wake: { quest: q.id, n: 4 }, note: "open", from: "you" })
    return { q, note }
  }
  const stalled = (["posted", "planning", "working", "judging", "pushing"] as const).map(state => make({ state }))
  const held = (["paused", "push?", "asking", "delivered", "stopped"] as const).map(state => make({ state }))
  const waiting = (["owner", "limit", "quest", "room"] as const).map(cause => make({ events: [{ at: since, what: "waits", cause }] }))
  const full = make({ looked: Array.from({ length: 50 }, (_, i) => "old" + i) })
  tick()
  assert.equal(all("message").length, 0, "A preparation gap opened a God wake")
  const watched = [...stalled, full].map(read)
  for (const q of watched) {
    assert.equal(q.help?.case, undefined)
    assert.deepEqual(q.looked?.slice(-1), [prep.key])
    assert.ok(q.looked!.length <= 50)
  }
  tick()
  for (const q of [...held, ...waiting, ...watched]) assert.equal(read(q), q)
  console.log("Five open states, capped history and a restarted watcher. No God calls or repeated writes. Pauses, approval and resource waits unchanged.")
  for (const text of ["Manter pendente a decisão anterior, sem repetir a pergunta.", "Review this release?", "Restart now", ""]) {
    const { q, note } = legacy()
    const answer = { fix: { do: "ask", text }, reply: "Write a technical question?" }
    assert.ok(stuck.applyWakeAnswer(p, note, answer).ok)
    const fresh = read(q)
    assert.equal(fresh.help?.case, undefined)
    assert.equal(fresh.help?.question, undefined)
    assert.equal(fresh.help?.total, 2)
    assert.equal(fresh.state, "pushing")
    assert.deepEqual(fresh.events, q.events)
    assert.equal(get("message", note.id)?.note, "done")
    assert.ok(stuck.applyWakeAnswer(p, note, answer).ok)
    assert.equal(read(q), fresh)
  }
  const old = legacy()
  tick()
  assert.equal(read(old.q).help?.case, undefined)
  assert.equal(get("message", old.note.id)?.note, "done")
  assert.equal(all("message").some(m => m.asks || m.note === "open"), false)
  const existing = make({ help: { state: "asked", n: 5, total: 3, reasons: [], mustAsk: true, question: "Choose a release window?", case: prep } })
  tick()
  assert.equal(read(existing), existing)
  const needs = openNeeds({ quests: all("quest"), projects: [p], messages: all("message"), users: [] })
  assert.ok(needs.some(x => x.quest === existing.id && x.kind === "question"))
  assert.equal(needs.some(x => x.quest && stalled.some(q => q.id === x.quest)), false)
  console.log("Four legacy responses and a pre-deploy wake closed without a question, fabricated approval, changed event, restart or push. Existing question retained.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
