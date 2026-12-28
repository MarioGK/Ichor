/** Tests for shared-workspace tidy routine privacy, empty folder hash consistency, and Angel provider error surfacing. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Habit, Project, Quest, Run, RunTold, Todo } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-god-angel-fixes-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  // Load quests before engine modules to avoid the part/threads/turn import cycle.
  await import("../../src/quests.ts")
  const { all, get, save, savePeople } = await import("../../src/store.ts")
  const { wish, buildTurn } = await import("../../src/god.ts")
  const { todoScope } = await import("../../src/god/todo-review.ts")
  const { applyStep } = await import("../../src/god/apply.ts")
  const { shortHash } = await import("../../src/god/shared.ts")
  const { habitsDue } = await import("../../src/habits.ts")
  const { runNow } = await import("../../src/schedules.ts")
  const { judging, providerFailureDetail } = await import("../../src/engine/judging.ts")
  const { byAgent } = await import("../../src/servers.ts")

  const now = Date.UTC(2026, 11, 28, 12, 0)
  const owner = save("user", { id: "owner", name: "Mario", email: "m@test.invalid", role: "owner", at: 1 })
  const guest = save("user", { id: "guest", name: "Sam", email: "s@test.invalid", role: "guest", at: 2 })
  const models = { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" }
  const p: Project = save("project", {
    id: "ichor",
    name: "Ichor",
    url: "https://example.invalid/ichor.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
  })
  const otherGod = save("project", { ...p, id: "other-god", name: "Other" })
  savePeople(p.id, [guest.id], [])

  // --- (a) Shared-workspace tidy-only routines ---
  const tidyHabit: Habit = save("habit", {
    id: "tidy-owner",
    project: p.id,
    text: "Tidy verified completed God to-dos.",
    by: owner.id,
    at: 1,
    next: now,
    on: true,
    tz: "UTC",
    when: { days: [0, 1, 2, 3, 4, 5, 6], at: "12:00" },
    tidyOnly: true,
  })
  const ordinaryHabit: Habit = save("habit", {
    ...tidyHabit,
    id: "ordinary-owner",
    text: "Summarize open quests.",
    tidyOnly: undefined,
    on: false,
    next: undefined,
  })
  const guestTidyHabit: Habit = save("habit", {
    ...tidyHabit,
    id: "tidy-guest",
    by: guest.id,
    on: false,
    next: undefined,
  })

  const shared = get("project", p.id)!
  const [dueNote] = habitsDue(now)
  assert.ok(dueNote, "Expected owner tidy routine to dispatch")
  assert.equal(dueNote.tidyOnly, true)
  assert.equal(dueNote.ownerOnly, true)
  assert.equal(todoScope(shared, [dueNote]), "private")

  // Close the due note via applyStep with a verified completion on a shared workspace.
  const delivered = save("quest", {
    id: "q-shipped",
    project: p.id,
    n: 1,
    state: "delivered",
    at: 1,
    ended: now - 10,
    round: 1,
    title: "Shipped",
    goal: "Done",
  })
  const todo: Todo = save("todo", {
    id: "td-done-1",
    project: p.id,
    by: "god",
    text: "Ship quest 1",
    state: "open",
    order: 1,
    at: 2,
    changed: 2,
    when: { with: delivered.id },
  })
  const run = { server: "local", thread: "thr-tidy", link: "", model: models.god, started: dueNote.at + 10 }
  applyStep(shared, [dueNote], {
    notes: [{ id: dueNote.id, became: "answer" }],
    todo: [{ do: "done", id: todo.id, why: "Quest 1 is delivered" }],
  }, run, true)
  assert.equal(get("todo", todo.id)?.state, "done", "Owner tidy routine must apply on shared workspace")

  // runNow() also keeps ownerOnly: true on shared workspace.
  const manual = runNow(`habit:${tidyHabit.id}`)
  assert.ok("habit" in manual && manual.habit === tidyHabit.id)
  assert.equal(manual.tidyOnly, true)
  assert.equal(manual.ownerOnly, true)
  assert.equal(todoScope(shared, [manual]), "private")

  // Non-tidy owner routine stays shared.
  const ordinaryNote = wish(shared, { text: ordinaryHabit.text, by: owner.id, habit: ordinaryHabit.id })
  assert.equal(ordinaryNote.tidyOnly, undefined)
  assert.equal(ordinaryNote.ownerOnly, undefined)
  assert.equal(todoScope(shared, [ordinaryNote]), "shared")

  // Member-authored, mismatched-sender, missing-sender, and other-God tidy dispatches must NOT gain ownerOnly.
  const guestNote = wish(shared, { text: guestTidyHabit.text, by: guest.id, habit: guestTidyHabit.id })
  assert.equal(guestNote.tidyOnly, true)
  assert.equal(guestNote.ownerOnly, undefined)
  assert.equal(todoScope(shared, [guestNote]), "none")

  const spoofNote = wish(shared, { text: tidyHabit.text, by: guest.id, habit: tidyHabit.id })
  assert.equal(spoofNote.tidyOnly, true)
  assert.equal(spoofNote.ownerOnly, undefined)
  assert.equal(todoScope(shared, [spoofNote]), "none")

  const noSenderNote = wish(shared, { text: tidyHabit.text, habit: tidyHabit.id })
  assert.equal(noSenderNote.tidyOnly, true)
  assert.equal(noSenderNote.ownerOnly, undefined)

  const godSenderNote = wish(shared, { text: tidyHabit.text, by: otherGod.id, habit: tidyHabit.id })
  assert.equal(godSenderNote.tidyOnly, true)
  assert.equal(godSenderNote.ownerOnly, undefined)
  assert.equal(todoScope(shared, [godSenderNote]), "none")

  const todo2 = save("todo", { ...todo, id: "td-keep-2", state: "open", ended: undefined, closed: undefined })
  applyStep(shared, [guestNote], {
    notes: [{ id: guestNote.id, became: "answer" }],
    todo: [{ do: "done", id: todo2.id, why: "Should be blocked" }],
  }, { ...run, started: guestNote.at + 10 }, true)
  assert.equal(get("todo", todo2.id)?.state, "open", "Member tidy routine must not modify todos")

  console.log("(a) Shared-workspace tidy routines: owner runs are private and apply; member/non-owner/non-tidy stay non-private.")

  // --- (b) Folder instruction hash consistency ---
  const chatQuest = save("quest", {
    id: "q-chat",
    project: p.id,
    n: 2,
    state: "working",
    at: 10,
    round: 1,
    title: "Chat quest",
    goal: "Test folder hash",
  })
  const chatNote = wish(shared, { text: "Check status", by: owner.id, questChat: chatQuest.id })
  const emptyOff = { on: false, skills: [] }
  const emptyOn = { on: true, folder: "ichor", skills: [] }
  const filled = { on: true, folder: "ichor", general: "Keep replies concise.", skills: [] }

  const qc1 = buildTurn(shared, [chatNote], "", emptyOff, undefined)
  assert.equal(qc1.told.folder, "", "questChat empty folderHash must normalize to empty string")
  assert.notEqual(qc1.told.folder, shortHash(""))

  const qc2 = buildTurn(shared, [chatNote], "", emptyOn, qc1.told)
  assert.equal(qc2.told.folder, "")
  assert.ok(!qc2.message.includes("instructions cleared"), `Unexpected flap in questChat:\n${qc2.message}`)

  const qcWithLegacyUndef = buildTurn(shared, [chatNote], "", emptyOff, { ...qc1.told, folder: undefined as unknown as string })
  assert.ok(!qcWithLegacyUndef.message.includes("instructions cleared"))

  const ownerNote = wish(shared, { text: "Status?", by: owner.id })
  const norm1 = buildTurn(shared, [ownerNote], "", emptyOff, undefined)
  assert.equal(norm1.told.folder, "")
  assert.equal(norm1.told.folder, qc1.told.folder)

  const norm2 = buildTurn(shared, [ownerNote], "", emptyOn, norm1.told)
  assert.equal(norm2.told.folder, "")
  assert.ok(!norm2.message.includes("cleared or folder turned off"), `Unexpected flap in normal turn:\n${norm2.message}`)

  const normLegacyUndef: RunTold = { ...norm1.told, folder: undefined as unknown as string }
  const norm3 = buildTurn(shared, [ownerNote], "", emptyOff, normLegacyUndef)
  assert.ok(!norm3.message.includes("cleared or folder turned off"))

  const normFilled = buildTurn(shared, [ownerNote], "", filled, norm2.told)
  assert.ok(normFilled.told.folder !== "")
  assert.ok(normFilled.message.includes("Keep replies concise."))

  const normCleared = buildTurn(shared, [ownerNote], "", emptyOn, normFilled.told)
  assert.equal(normCleared.told.folder, "")
  assert.ok(normCleared.message.includes("cleared or folder turned off"), "Real instruction clear must still be reported")

  const qcFilled = buildTurn(shared, [chatNote], "", filled, qc2.told)
  assert.ok(qcFilled.told.folder !== "")
  const qcCleared = buildTurn(shared, [chatNote], "", emptyOff, qcFilled.told)
  assert.equal(qcCleared.told.folder, "")
  assert.ok(qcCleared.message.includes("instructions cleared"), "Real questChat clear must still be reported")

  console.log("(b) Folder instruction hash: empty instructions normalize to \"\" across questChat and normal turns without false clear flaps.")

  // --- (c) Angel provider error surfacing ---
  const server = save("server", { id: "beta-gods", ssh: "beta.invalid", on: true })
  const commit = "b".repeat(40)
  const providerErr = 'unsupported tool output part type "input_image"; tool messages carry text only'

  assert.equal(
    providerFailureDetail({
      state: "failed",
      why: "The agent failed.",
      diagnostic: JSON.stringify({ cause: { error: { message: "Bad request Bearer sk-secret1234567890abcdef5678 in T3 Code" } } }),
    }),
    "Bad request Bearer (hidden) on the server",
  )
  assert.equal(providerFailureDetail({ state: "failed", why: "The agent failed." }), undefined)
  assert.equal(providerFailureDetail({ state: "done", diagnostic: "ignored" }), undefined)

  const judgeProject: Project = save("project", {
    ...p,
    id: "app",
    name: "App",
    url: "https://example.invalid/app.git",
  })

  async function runJudgeWithFailure(id: string, model: string, error: unknown): Promise<import("../../src/engine/kept.ts").Kept> {
    const n = all("quest").length + 1
    const branch = `ichor/q${n}-judge-${model === FLASH_ANGEL ? "flash-" : ""}1`
    const judge: Run = { server: server.id, thread: `thr-${id}`, link: `t3://trial/${id}`, branch, model, started: Date.now() }
    const q = save("quest", {
      id,
      project: judgeProject.id,
      n,
      title: `Judge ${id}`,
      goal: "Verify error surfacing",
      state: "judging",
      at: Date.now(),
      round: 1,
      commit,
      provedCommit: commit,
      judge,
    } as import("../../src/engine/kept.ts").Kept) as import("../../src/engine/kept.ts").Kept
    byAgent.run = async (_, script) => {
      if (script.includes("thread show")) {
        return {
          ok: true,
          err: "",
          out: JSON.stringify({
            thread: { threadId: judge.thread, status: "failed", link: judge.link, runCount: 1, latestRunId: "r1", activeRunId: null, updatedAt: new Date().toISOString() },
            messages: [],
            error,
          }),
        }
      }
      return { ok: true, out: "", err: "" }
    }
    await judging(judgeProject, q)
    return get("quest", q.id)! as import("../../src/engine/kept.ts").Kept
  }

  // Non-Flash Angel preserves sanitized provider error instead of generic "The agent failed."
  const nonFlashQuest = await runJudgeWithFailure(
    "q-nonflash",
    "codex/gpt-5",
    `OpenCode failed: ${providerErr} Bearer sk-secret1234567890abcdef5678`,
  )
  const nonFlashLost = nonFlashQuest.events?.findLast(e => e.what === "lost")
  assert.ok(nonFlashLost?.why?.includes(providerErr), `Expected provider error in lost.why, got: ${nonFlashLost?.why}`)
  assert.ok(!nonFlashLost?.why?.includes("The agent failed."), `Generic error should be replaced, got: ${nonFlashLost?.why}`)
  assert.ok(!nonFlashLost?.why?.includes("sk-secret1234567890abcdef5678"), "Secrets must be scrubbed from lost.why")
  assert.ok(nonFlashLost?.why?.includes("(hidden)"))

  // Flash Angel non-image provider error preserves sanitized detail while keeping recovery prefix.
  const flashOtherQuest = await runJudgeWithFailure(
    "q-flash-other",
    FLASH_ANGEL,
    "upstream 502 Bad Gateway from T3 Code provider",
  )
  const flashOtherLost = flashOtherQuest.events?.findLast(e => e.what === "lost")
  assert.ok(flashOtherLost?.why?.startsWith("The Angel gave no verdict with proof: "), `Expected recovery prefix, got: ${flashOtherLost?.why}`)
  assert.ok(flashOtherLost?.why?.includes("upstream 502 Bad Gateway"), `Expected detail in Flash lost.why, got: ${flashOtherLost?.why}`)
  assert.ok(!flashOtherLost?.why?.includes("T3 Code"), "Legacy engine text must be scrubbed")

  // Flash Angel input_image rejection still triggers flashImageFailure recovery.
  const flashImgQuest = await runJudgeWithFailure("q-flash-img", FLASH_ANGEL, providerErr)
  const flashImgLost = flashImgQuest.events?.findLast(e => e.what === "lost")
  assert.equal(flashImgQuest.flashFailures?.images, 1)
  assert.equal(flashImgQuest.flashFailures?.count, 1)
  assert.match(flashImgLost?.why ?? "", /DeepSeek Flash rejected input_image/)

  console.log("(c) Angel provider error surfacing: real sanitized errors preserved; Flash image recovery unchanged.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
