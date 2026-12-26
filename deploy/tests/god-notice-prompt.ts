/**
 * Checks the proactive God notice prompt contract on eligible owner routine and to-do turns,
 * its absence from human, member, peer and recovery prompts, and recovery's fix/reply shape.
 */
import { mkdtempSync, rmSync } from "node:fs"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const tmp = mkdtempSync("/tmp/ichor-god-notice-prompt-test-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

let code = 0
try {
  const prompts = await import("../../src/prompts.ts")
  const god = await import("../../src/god.ts")
  const store = await import("../../src/store.ts")
  const { NOTICE_PROMPT, noticePrompt } = await import("../../src/god/notice-prompt.ts")
  type Message = import("../../src/types.ts").Message
  type Project = import("../../src/types.ts").Project
  type Quest = import("../../src/types.ts").Quest

  need(prompts.FIX.includes('"fix"') && prompts.FIX.includes('"reply"') && !prompts.FIX.includes('"notice"'),
    `Recovery must keep only fix and reply:\n${prompts.FIX}`)
  need(NOTICE_PROMPT.includes('Optional top-level field "notice":{"kind":"message"|"progress"|"warning"|"request","text":"","quest":N}'),
    `Notice contract is missing the exact field shape:\n${NOTICE_PROMPT}`)
  for (const part of [
    "One notice replaces the visible reply for this occurrence",
    "put all its words only in notice.text",
    "message=",
    "progress=",
    "warning=",
    "request=a real question",
    '"asks":true',
    '"answers"',
    '"quest":N is optional and only a current quest number in this workspace',
    'Keep "notes" classification and settlement fields as usual',
    "never invents an action, grants approval or bypasses a pickup hold",
    "Stay silent (no notice) when there is nothing useful to tell the owner",
  ]) need(NOTICE_PROMPT.includes(part), `Notice contract misses "${part}":\n${NOTICE_PROMPT}`)

  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }
  const owner = store.save("user", { id: "u-owner", name: "Alex", email: "alex@test.invalid", role: "owner", at: 1 })
  const guest = store.save("user", { id: "u-guest", name: "Sam", email: "sam@test.invalid", role: "guest", at: 2 })
  const p: Project = store.save("project", {
    id: "proj-main", name: "Lantern", url: "https://example.invalid/lantern.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
  })
  const other = store.save("project", {
    id: "proj-other", name: "Harbor", url: "https://example.invalid/harbor.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
  })
  store.savePeople(p.id, [guest.id], [])
  const folder = { on: false, skills: [] }
  const now = () => store.get("project", p.id)!

  const humanNote = god.wish(p, { text: "Please check the invoices.", by: owner.id })
  const habitNote = god.wish(p, { text: "Check the release queue.", by: owner.id, habit: "h-notice" })
  const todoNote = god.wish(p, { text: "Remind the owner about the release.", todo: { id: "td-notice", why: "time" } })
  const memberHabit = god.wish(p, { text: "Member routine.", by: guest.id, habit: "h-member" })
  const memberTodo = god.wish(p, { text: "Member todo.", by: guest.id, todo: { id: "td-member", why: "time" } })
  const peerHabit = god.wish(p, { text: "Peer routine.", by: other.id, habit: "h-peer" })
  const peerTodo = god.wish(p, { text: "Peer todo.", by: other.id, todo: { id: "td-peer", why: "time" } })

  need(noticePrompt([habitNote]) === NOTICE_PROMPT, "Owner routine note must be eligible.")
  need(noticePrompt([todoNote]) === NOTICE_PROMPT, "Owner to-do note must be eligible.")
  need(noticePrompt([habitNote, todoNote]) === NOTICE_PROMPT, "Owner routine and to-do notes together are eligible.")
  need(noticePrompt([habitNote, humanNote]) === undefined, "A mixed human note must not be eligible.")
  need(noticePrompt([memberHabit]) === undefined && noticePrompt([memberTodo]) === undefined, "Member notes must not be eligible.")
  need(noticePrompt([peerHabit]) === undefined && noticePrompt([peerTodo]) === undefined, "Peer notes must not be eligible.")

  const humanFull = god.buildTurn(p, [humanNote], "", folder, undefined)
  need(humanFull.full && !humanFull.message.includes(NOTICE_PROMPT), `Human full turn must not receive notice instructions:\n${humanFull.message}`)
  const humanTold = humanFull.told

  const humanDelta = god.buildTurn(p, [humanNote], "", folder, humanTold)
  need(!humanDelta.full && !humanDelta.message.includes(NOTICE_PROMPT), `Human incremental turn must not receive notice instructions:\n${humanDelta.message}`)

  for (const [label, note] of [["routine", habitNote], ["to-do", todoNote]] as const) {
    const full = god.buildTurn(p, [note], "", folder, undefined)
    need(full.full && full.message.includes(NOTICE_PROMPT), `Eligible ${label} full turn misses notice instructions:\n${full.message}`)
    const delta = god.buildTurn(p, [note], "", folder, humanTold)
    need(!delta.full && delta.message.includes(NOTICE_PROMPT), `Eligible ${label} incremental turn misses notice instructions:\n${delta.message}`)
  }

  const habitFull = god.buildTurn(p, [habitNote], "", folder, undefined)
  const humanAfterRoutine = god.buildTurn(p, [humanNote], "", folder, habitFull.told)
  need(!humanAfterRoutine.full && !humanAfterRoutine.message.includes(NOTICE_PROMPT),
    `Human turn in a reused routine thread must not receive notice instructions:\n${humanAfterRoutine.message}`)
  const routineAfterHuman = god.buildTurn(p, [habitNote], "", folder, humanTold)
  need(!routineAfterHuman.full && routineAfterHuman.message.includes(NOTICE_PROMPT),
    `Routine turn in a reused human thread must receive notice instructions:\n${routineAfterHuman.message}`)

  for (const [label, note] of [["member routine", memberHabit], ["member to-do", memberTodo], ["peer routine", peerHabit], ["peer to-do", peerTodo]] as const) {
    const full = god.buildTurn(now(), [note], "", folder, undefined)
    need(!full.message.includes(NOTICE_PROMPT), `${label} full turn must not receive notice instructions:\n${full.message}`)
    const delta = god.buildTurn(now(), [note], "", folder, humanTold)
    need(!delta.full && !delta.message.includes(NOTICE_PROMPT), `${label} incremental turn must not receive notice instructions:\n${delta.message}`)
    const reused = god.buildTurn(now(), [note], "", folder, habitFull.told)
    need(!reused.full && !reused.message.includes(NOTICE_PROMPT), `${label} in a reused routine thread must not receive notice instructions:\n${reused.message}`)
  }

  store.save("quest", { id: "q-wake", n: 1, project: p.id, title: "Stuck work", goal: "g", state: "stuck", round: 1, at: 1 } satisfies Quest)
  const wake: Message = { id: "wake-q-wake-1", project: p.id, from: "you", text: "", at: 50, note: "open", wake: { quest: "q-wake", n: 1 } }
  const recovery = god.buildTurn(now(), [wake], "", folder, undefined)
  need(recovery.full && recovery.message.startsWith(prompts.FIX) && recovery.told.recoveryOnly === true,
    `Recovery must start with FIX and mark its told recovery-only:\n${recovery.message}`)
  need(!recovery.message.includes(NOTICE_PROMPT) && !recovery.message.includes('"notice"'),
    `Recovery must not receive notice instructions:\n${recovery.message}`)
  need(!recovery.message.includes("Open notes (handle every one):") && !recovery.message.includes("Abilities:"),
    `Recovery must expose only fix and reply:\n${recovery.message}`)
  const reusedRecovery = god.buildTurn(now(), [wake], "", folder, habitFull.told)
  need(!reusedRecovery.full && reusedRecovery.message.startsWith(prompts.FIX)
    && !reusedRecovery.message.includes(NOTICE_PROMPT) && !reusedRecovery.message.includes('"notice"'),
    `Recovery in a reused routine thread must expose only fix and reply:\n${reusedRecovery.message}`)

  console.log("All God notice prompt checks passed.")
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
