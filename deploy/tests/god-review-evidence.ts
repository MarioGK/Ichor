/** Exercise the real addition, timeout, and verdict paths using an isolated beta transport. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project, Quest } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-review-evidence-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { act, pauseTiming } = await import("../../src/quests.ts")
  const { fallbackAbout, wish } = await import("../../src/god/notes.ts")
  const { judging } = await import("../../src/engine/judging.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { all, get, save } = await import("../../src/store.ts")
  const at = Date.now()
  const p = save("project", { id: "city", name: "City", branch: "main", url: "https://example.invalid/repo",
    push: "ask", models: BALANCED, members: ["guest"] } as Project)
  for (const role of ["owner", "guest"] as const)
    save("user", { id: role, role, name: role, email: role + "@example.invalid", at })
  const beta = save("server", { id: "beta-gods", on: true, only: "gods", ssh: "beta-gods",
    load: { at, online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 },
  })
  const commit = "a".repeat(40)
  const base: Quest = { id: "inbox", project: p.id, n: 84, title: "Inbox", goal: "Test returning to Inbox.",
    state: "judging", at, round: 1, commit, words: ["Verify navigation."],
    judge: { started: at, thread: "review", model: FLASH_ANGEL, server: beta.id, branch: "ichor/q84-judge-flash-1", link: "", heard: 1 } }
  const current = () => get("quest", base.id) as Kept
  const report = "Independent check of the existing requirements uncovered a reproducible failure. bun deploy/tests/inbox-moments-page.ts --require-browser on 95ed182f2 exited 1 after six minutes with navigation stale Inbox scene at 360, 390 and 1440. Exercise real same-document navigation from Inbox and back. Preserve all assertions and evidence. No scope change."
  save("quest", base)
  const id = act(base, "say", report, "owner")?.note
  assert.ok(id)
  const note = get("message", id)!
  fallbackAbout(p, note)
  assert.equal(all("quest").length, 1, "A failed check of an existing wish must not create a second quest.")
  assert.equal(note.note, "done")
  assert.equal(note.became?.kind, "steer")
  assert.equal(note.became?.quest, base.id)
  assert.equal(current().goal, base.goal)
  assert.deepEqual(current().judge, base.judge)
  assert.equal(current().state, "judging")
  assert.equal(current().commit, commit)
  assert.ok(current().words?.at(-1)?.includes(report))
  assert.equal(all("task").length, 0)
  assert.equal(all("message").length, 1)
  assert.equal(wish(p, { id, about: base.id, text: report, by: "owner" }).id, id)
  assert.equal(current().words?.length, 2)
  console.log("One quest, same Angel, original goal and commit, one report, no new task or question.")

  const sent: string[] = []
  let turn = 1
  let onPicture: (() => void) | undefined
  const ok = (out = "") => ({ ok: true, out, err: "" })
  byAgent.run = async (s, script, env, input) => {
    assert.equal(s.id, beta.id)
    if (env.FILE) {
      onPicture?.()
      return ok("@no unavailable")
    }
    if (script.includes("thread show")) return ok(JSON.stringify({
      thread: { link: "fake-link", status: "completed", runCount: turn },
      messages: [{ role: "assistant", text: JSON.stringify({ passed: true, evidence: ["src/inbox.ts navigation returned to Inbox"],
        shots: onPicture ? ["/tmp/inbox.png"] : [] }) }],
    }))
    if (script.includes("thread send")) {
      sent.push(input)
      return ok()
    }
    if (script.includes("thread settle")) return ok()
    throw Error("Unexpected command " + script)
  }
  await judging(p, current())
  assert.equal(sent.length, 1)
  assert.ok(sent[0]!.includes(report))
  assert.equal(current().state, "judging")
  assert.equal(current().judge?.heard, 2)
  Object.assign(pauseTiming, { ms: 0, lookMs: 0 })
  await judging(p, current())
  assert.equal(current().state, "judging", "Same-turn evidence predates the report, even after quiet time.")
  turn++
  await judging(p, current())
  assert.equal(current().state, "push?")
  assert.equal(current().passed, commit)
  assert.equal(sent.length, 1)
  console.log("Angel received the report once. Only a new verdict reached push approval.")

  save("quest", { ...base, judge: { ...base.judge!, thread: "late-evidence" } })
  onPicture = () => { act(current(), "say", report, "owner") }
  await judging(p, current())
  assert.equal(current().words?.length, 2)
  assert.equal(current().state, "judging", "Evidence arriving during screenshot collection must invalidate a stale pass.")
  assert.equal(current().judge?.ended, undefined)
  assert.equal(current().passed, undefined)
  console.log("Evidence arriving during screenshot collection blocked the stale pass.")

  onPicture = undefined
  save("quest", base)
  const auto = save("project", { ...p, push: "alone" })
  for (const source of [
    { text: "Update Q84 to also cover Safari" },
    { text: "Also cover Safari", re: { quest: base.id, from: "quest" as const, text: base.title } },
    { text: "Add Safari coverage", about: base.id },
    { text: "Add Safari coverage", questChat: base.id },
  ]) {
    const pending = wish(auto, { ...source, by: "owner" })
    await judging(auto, current())
    assert.equal(current().state, "judging", pending.text)
    assert.equal(current().passed, undefined)
    save("message", { ...pending, note: "done" })
  }
  for (const text of ["Status Q84", "Update Q85 to cover Safari", "Update Q84 and Q85 to cover Safari", "Create a separate quest for Q84"]) {
    wish(auto, { by: "owner", text })
  }
  const failed = wish(auto, { by: "owner", text: "Update Q84 to cover Safari" })
  save("message", { ...failed, state: "failed" })
  await judging(auto, current())
  assert.equal(current().state, "pushing")
  console.log("Automatic release waited for the targeted update. Unrelated, ambiguous, separate and failed notes did not block it.")

  save("project", p)
  save("quest", base)
  const beforeNotes = structuredClone(current())
  const add = (text: string, extra: Partial<Parameters<typeof wish>[1]> = {}) =>
    wish(p, { by: "owner", text, about: base.id, ...extra })
  for (const m of [
    add(report, { by: "guest" }), add(report, { by: "other" }), add(report, { habit: "daily" }),
    add(report, { about: "absent" }), add(report, { media: ["picture"] }),
    add(report + " Start a separate quest."), add(report + " Also build a calendar."),
    add(report + " Update Q52."), add("No scope change. Tests look good, ship it."),
    add("I would like a new page."), add("The build failed. Can we add a calendar?"),
  ]) assert.equal(m.note, "open", m.text)
  assert.deepEqual(current(), beforeNotes)
  const recovered = save("message", { id: "before-crash", project: p.id, by: "owner", from: "you",
    text: report, about: base.id, note: "open", at })
  assert.equal(fallbackAbout(p, recovered), true)
  assert.equal(get("message", recovered.id)?.became?.quest, base.id)
  assert.equal(all("quest").length, 1)
  const separate = add("Add a calendar in a new quest.")
  assert.ok(fallbackAbout(p, separate))
  assert.equal(all("quest").length, 2)
  assert.ok(all("quest").some(q => q.id !== base.id && q.goal.includes("Add a calendar")))
  console.log("Separate work kept its follow-up. Ambiguous, guest and unrelated messages stayed with the God.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
// The screenshot collector leaves a 25-second fallback timer after the transport returns.
process.exit(0)
