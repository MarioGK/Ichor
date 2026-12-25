/**
 * Unit tests for Learn with a named source (src/lessons.ts, src/care.ts, src/suggest.ts):
 * - Collecting sources: English and Portuguese corrections paired with previous message,
 *   false friends ("run it again", "roda de novo", etc.) left out, repeated wishes within 21 days
 *   in other words, room & guest & other-God & habit messages left out, guest-room quests left out
 * - Angel findings (Q12-F3 with weight & rounds), failed task checks (Q12-T2 from tried & again/fault),
 *   undone routines (R-...), declined cards (M-...), stopped quests (Q...), folder Take back commits (C-...)
 * - Secrets hidden in prompt with hide(), rejected in agent output with looksSecret()
 * - Source validation: missing, empty, invented, or partially invented source IDs are dropped;
 *   plain-words labels stored in Memory.from / Skill.from (saying "Angel") and shown in changes
 * - Kind "god": applied with undo, deduplicated with alike(), capped at 60, never drops said:true
 * - Kind "folder-skill": code-checked proof rule (Leader skill tried >= 2 or >= 2 distinct delivered quests),
 *   same-meaning dedup after No under a different name, SKILL.md passes parseSkill with source at end,
 *   answer("do") refuses plainly when folder is off
 * - nothing(p, "improve") gate with non-quest sources and "Nothing new to learn." on empty learn runs
 */
import { mkdtempSync, rmSync } from "node:fs"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}
function eq<T>(got: T, want: T, what: string) {
  if (got !== want) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
}

const ownTmp = mkdtempSync("/tmp/ichor-lessons-test-")
process.env.HOME = ownTmp
process.env.ICHOR_HOME = `${ownTmp}/ichor`
process.env.T3CODE_HOME = `${ownTmp}/t3`
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => {
  try { rmSync(ownTmp, { recursive: true, force: true }) } catch {}
})

const store = await import("../../src/store.ts")
const lessons = await import("../../src/lessons.ts")
const care = await import("../../src/care.ts")
const suggest = await import("../../src/suggest.ts")
const home = await import("../../src/home.ts")
const { tag, NOTE } = await import("../../src/leaders.ts")
import type { Leader, Memory, Project, Routine } from "../../src/types.ts"

const { all, get, remove, save } = store
const DAY = 86_400_000
const now = Date.parse("2026-06-12T15:00:00Z")

const models: Project["models"] = {
  god: "a/b:low",
  leader: "a/b:low",
  party: "a/b:low",
  judge: "a/b:low",
  helper: "a/b:low",
}

save("server", { id: "alpha", ssh: null, on: true })
save("user", { id: "u-owner", name: "Owner", email: "owner@example.com", role: "owner", at: now - 30 * DAY })
save("user", { id: "u-guest", name: "Guest", email: "guest@example.com", role: "guest", at: now - 30 * DAY })

const p = save("project", {
  id: "p-learn",
  name: "Lantern",
  url: "https://example.invalid/lantern.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models,
})
const pOther = save("project", {
  id: "p-other",
  name: "Other",
  url: "https://example.invalid/other.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models,
})
const guestRoom = save("room", {
  id: "room-guests",
  name: "Shared Hall",
  owner: "u-owner",
  members: ["u-owner", "u-guest"],
  gods: [p.id],
  at: now - 30 * DAY,
})

// 1. Correction heuristic: English, Portuguese, and false friends.
{
  const positives = [
    "No, I meant the bottom bar, not the header.",
    "no I meant keep it dark",
    "That is not what I asked for.",
    "That's not what I wanted",
    "I already said never push without tests.",
    "Again? You broke the login form.",
    "You forgot the mobile check again.",
    "Not again, the menu is cut off!",
    "You did it again.",
    "Não, eu quis dizer o botão de baixo.",
    "nao, eu quis dizer outra pagina",
    "Não foi isso que eu pedi.",
    "nao foi isso",
    "Eu já disse para testar no celular.",
    "eu ja disse isso antes",
    "De novo?! Quebrou o layout.",
    "Esqueceu o teste de novo.",
    "Aconteceu de novo o mesmo erro.",
  ]
  for (const s of positives) {
    need(lessons.isCorrectionCandidate(s), `Should detect correction candidate: ${JSON.stringify(s)}`)
  }

  const falseFriends = [
    "Run it again",
    "Please run it again",
    "Can you run the tests again?",
    "Try again",
    "Please try that again",
    "Check it again",
    "Deploy it again",
    "Start it again",
    "Test the build again",
    "Do it again",
    "Roda de novo",
    "Roda isso de novo",
    "Tenta de novo",
    "Testa o build de novo",
    "Faz de novo por favor",
    "Add a button to the schedules page",
    "No problem, run it again",
  ]
  for (const s of falseFriends) {
    need(!lessons.isCorrectionCandidate(s), `False friend must NOT be flagged as correction: ${JSON.stringify(s)}`)
  }
}

// 2. Collecting sources: corrections paired with prior message, repeated wishes within 21 days,
//    room/guest/other-God/habit exclusions, findings, task checks, undone routines, declined cards, take-backs, secrets.
{
  // Nothing new at all initially.
  eq(care.nothing(p, "improve"), lessons.NOTHING_TO_LEARN, "Initial workspace with no sources must say Nothing new to learn.")

  // Chat messages in workspace's own chat (with preceding context).
  save("message", { id: "msg-god-before1", project: p.id, from: "god", text: "I moved the button to the top bar.", at: now - 5 * 60_000 })
  save("message", { id: "msg-en-corr01", project: p.id, from: "you", by: "u-owner", text: "No, I meant the bottom bar so my thumb reaches it.", at: now - 4 * 60_000 })
  save("message", { id: "msg-god-before2", project: p.id, from: "god", text: "I added a light theme toggle.", at: now - 3 * 60_000 })
  save("message", { id: "msg-pt-corr02", project: p.id, from: "you", by: "u-owner", text: "Nao foi isso! Eu ja disse para nunca usar tema claro. token=ghp_1234567890abcdef1234", at: now - 2 * 60_000 })
  // False friend in workspace chat -> must NOT be collected!
  save("message", { id: "msg-ff-run003", project: p.id, from: "you", by: "u-owner", text: "Run it again please.", at: now - 90_000 })

  // Excluded messages: room message, guest message, other God message, habit message, back message!
  save("message", { id: "msg-rm-excl01", project: p.id, room: guestRoom.id, from: "you", by: "u-owner", text: "No, I meant something secret in the guest room.", at: now - 80_000 })
  save("message", { id: "msg-gu-excl02", project: p.id, from: "you", by: "u-guest", text: "No, I meant guest opinion.", at: now - 70_000 })
  save("message", { id: "msg-og-excl03", project: p.id, from: "you", by: pOther.id, text: "I already said from another God.", at: now - 60_000 })
  save("message", { id: "msg-hb-excl04", project: p.id, from: "you", by: "u-owner", habit: "hab-1", text: "I already said from a habit.", at: now - 50_000 })
  save("message", { id: "msg-bk-excl05", project: p.id, from: "you", by: "u-owner", back: true, text: "No, I meant from a back reply.", at: now - 40_000 })

  // Same wish again within 21 days in other words (messages that became quests).
  save("message", {
    id: "msg-wish-old1", project: p.id, from: "you", by: "u-owner",
    text: "Increase the health check timeout when servers are under heavy load",
    became: { kind: "quest", quest: "q-10" },
    at: now - 10 * DAY,
  })
  save("message", {
    id: "msg-wish-new2", project: p.id, from: "you", by: "u-owner",
    text: "Raise server health check timeout during heavy load",
    became: { kind: "quest", quest: "q-12" },
    at: now - 60_000,
  })
  // Same wish > 21 days apart (25 days) -> NOT repeated within 21 days.
  save("message", {
    id: "msg-wish-far1", project: p.id, from: "you", by: "u-owner",
    text: "Export billing report as CSV archive",
    became: { kind: "quest", quest: "q-1" },
    at: now - 26 * DAY,
  })
  save("message", {
    id: "msg-wish-far2", project: p.id, from: "you", by: "u-owner",
    text: "Export billing report as CSV archive",
    became: { kind: "quest", quest: "q-2" },
    at: now - 1 * DAY,
  })
  // Repeated text that did NOT become a quest -> NOT collected as repeated wish!
  save("message", { id: "msg-noq-a1", project: p.id, from: "you", by: "u-owner", text: "Check database vacuum schedule weekly", at: now - 3 * DAY })
  save("message", { id: "msg-noq-a2", project: p.id, from: "you", by: "u-owner", text: "Check database vacuum schedule weekly", at: now - 1 * DAY })

  // Quests: Q10 (delivered), Q12 (delivered with finding Q12-F3 and failed task check Q12-T2), Q13 (stopped), Q14 (in guest room -> excluded!).
  save("quest", {
    id: "q-10", n: 10, project: p.id, title: "Health timeout", goal: "Raise timeout",
    state: "delivered", round: 1, at: now - 10 * DAY, ended: now - 10 * DAY + 60_000,
    notes: ["msg-wish-old1"],
  })
  save("quest", {
    id: "q-12", n: 12, project: p.id, title: "Mobile drawer", goal: "Fix drawer overlap on 360px",
    state: "delivered", round: 2, at: now - 2 * 60_000, ended: now - 60_000,
    notes: ["msg-wish-new2"],
    findings: [
      { n: 3, text: "Bottom bar covers Send button on 360px screen with sk-live-1234567890abcdef123456", plain: "Bottom bar covers Send on 360px", weight: "must", rounds: [1, 2], open: false },
    ],
    events: [
      { at: now - 2 * 60_000, what: "posted" },
      { at: now - 90_000, what: "again", n: 2, cause: "fault", why: "phone.ts failed overflow check" },
      { at: now - 60_000, what: "delivered" },
    ],
  })
  save("task", {
    id: "t-12-2", quest: "q-12", n: 2, title: "Drawer CSS", brief: "Adjust padding",
    after: [], state: "done", tries: 2, tried: ["Missing safe-area inset on iOS"],
  })
  save("quest", {
    id: "q-13", n: 13, project: p.id, title: "Stopped experiment", goal: "Try new cache",
    state: "stopped", why: "Owner stopped it", round: 1, at: now - 40_000, ended: now - 35_000,
  })
  save("quest", {
    id: "q-14", n: 14, project: p.id, room: guestRoom.id, by: "u-guest", title: "Guest room quest", goal: "Guest secret goal",
    state: "delivered", round: 1, at: now - 30_000, ended: now - 25_000,
    findings: [{ n: 1, text: "Guest room finding must never leak", weight: "must", rounds: [1], open: false }],
  })

  // Undone routine + declined card + folder Take back commit.
  save("routine", { id: "r-tidy-und001", project: p.id, kind: "tidy", state: "undone", at: now - 20_000, ended: now - 19_000, undoneAt: now - 15_000, changes: ["Lantern: dropped note"] })
  save("message", {
    id: "msg-dec-card01", project: p.id, from: "god", text: "Suggestion: change servers", at: now - 25_000, asks: false,
    suggest: { key: "servers:only:alpha", kind: "servers", rule: "only", servers: ["alpha"], why: "Faster", state: "no", at: now - 10_000 },
  })
  const fakeCommits = [
    { commit: "a1b2c3d4e5f60123456789abcdef0123456789ab", why: "Take back deadbee: Tighten instructions", who: "the owner", at: now - 5_000 },
    { commit: "9999999999999999999999999999999999999999", why: "Normal save not a take back", who: "the owner", at: now - 4_000 },
  ]

  const ctx = lessons.collectSources(p, { takeBacks: fakeCommits })

  // Verify expected IDs are collected.
  const enId = `M-${tag("msg-en-corr01")}`
  const ptId = `M-${tag("msg-pt-corr02")}`
  const rwId = `M-${tag("msg-wish-new2")}`
  const decId = `M-${tag("msg-dec-card01")}`
  const undId = `R-${tag("r-tidy-und001")}`
  const tbId = "C-a1b2c3d"

  need(ctx.sources.has("Q12"), "Q12 must be collected")
  need(ctx.sources.has("Q13"), "Stopped quest Q13 must be collected")
  need(!ctx.sources.has("Q14"), "Guest-room quest Q14 must NOT be collected")
  need(!ctx.sources.has("Q14-F1"), "Guest-room finding Q14-F1 must NOT be collected")

  const f3 = ctx.sources.get("Q12-F3")
  need(!!f3 && f3.detail.includes("must") && f3.detail.includes("1, 2"), `Q12-F3 must include weight and rounds: ${f3?.detail}`)
  need(f3.label === "Quest 12, found by the Angel", `Q12-F3 plain label must say Angel: ${f3.label}`)
  need(!f3.detail.includes("sk-live-1234567890abcdef123456") && f3.detail.includes("(hidden)"), `Secrets in findings must be hidden: ${f3.detail}`)

  const t2 = ctx.sources.get("Q12-T2")
  need(!!t2 && t2.detail.includes("safe-area") && t2.detail.includes("phone.ts"), `Q12-T2 must include task.tried and again fault: ${t2?.detail}`)

  const enSrc = ctx.sources.get(enId)
  need(!!enSrc && enSrc.detail.includes("Before (God): I moved the button to the top bar.") && enSrc.detail.includes("bottom bar"), `English correction must include prior message: ${enSrc?.detail}`)
  eq(enSrc.label, "your message of 12 June", "Correction label format")

  const ptSrc = ctx.sources.get(ptId)
  need(!!ptSrc && ptSrc.detail.includes("Before (God): I added a light theme toggle."), `Portuguese correction must include prior message: ${ptSrc?.detail}`)
  need(!ptSrc.detail.includes("ghp_1234567890abcdef1234") && ptSrc.detail.includes("(hidden)"), `Secrets in chat must be hidden: ${ptSrc.detail}`)

  need(!ctx.sources.has(`M-${tag("msg-ff-run003")}`), "False friend 'Run it again' must NOT be collected")
  need(!ctx.sources.has(`M-${tag("msg-rm-excl01")}`), "Room message must NOT be collected")
  need(!ctx.sources.has(`M-${tag("msg-gu-excl02")}`), "Guest message must NOT be collected")
  need(!ctx.sources.has(`M-${tag("msg-og-excl03")}`), "Other God message must NOT be collected")
  need(!ctx.sources.has(`M-${tag("msg-hb-excl04")}`), "Habit message must NOT be collected")
  need(!ctx.sources.has(`M-${tag("msg-bk-excl05")}`), "Back message must NOT be collected")

  const rwSrc = ctx.sources.get(rwId)
  need(!!rwSrc && rwSrc.kind === "repeat-wish" && rwSrc.detail.includes("Repeated wish"), `Repeated wish within 21d must be collected: ${JSON.stringify(rwSrc)}`)
  need(!ctx.sources.has(`M-${tag("msg-wish-far2")}`), "Wish >21 days apart must NOT be collected as repeated wish")
  need(!ctx.sources.has(`M-${tag("msg-noq-a2")}`), "Repeated text that did not become a quest must NOT be collected")

  need(ctx.sources.has(decId), `Declined card ${decId} must be collected`)
  need(ctx.sources.has(undId), `Undone routine ${undId} must be collected`)
  need(ctx.sources.has(tbId), `Folder Take back commit ${tbId} must be collected`)
  need(!ctx.sources.has("C-9999999"), "Non-take-back commit must NOT be collected")

  // Prompt places findings & corrections BEFORE old history and omits guest-room quest.
  const prompt = care.ask(p, "improve")
  need(prompt.length < 30_000, `Prompt too long: ${prompt.length}`)
  need(!prompt.includes("Guest room quest") && !prompt.includes("Guest secret goal") && !prompt.includes("guest room"), "Prompt must contain nothing from guest rooms")
  const idxFindings = prompt.indexOf("## Findings and failed checks")
  const idxCorr = prompt.indexOf("## Corrections and things taken back")
  const idxHist = prompt.indexOf("## Quest history")
  need(idxFindings > 0 && idxCorr > idxFindings && idxHist > idxCorr, `Findings and corrections must come before Quest history: ${idxFindings}, ${idxCorr}, ${idxHist}`)
}

// 3. Source validation (missing, empty, invented, partially invented dropped) + plain words in Memory.from / Skill.from / changes.
const ada: Leader = save("leader", {
  id: "lead-ada-654321",
  project: p.id,
  name: "Ada",
  field: "UI",
  avatar: 1,
  xp: 0,
  level: 1,
  delivered: 2,
  memory: [],
  skills: [
    { id: "sk-untried-111111", name: "Draft skill", text: "Draft workflow", tried: 1, at: now - 5 * DAY },
    { id: "sk-proved-222222", name: "Mobile verify", text: "Check 360px and 390px layout with touch before shipping.", tried: 2, at: now - 3 * DAY },
  ],
  at: now - 20 * DAY,
})

{
  const rVal: Routine = save("routine", { id: "r-val-1", project: p.id, kind: "improve", state: "running", at: now })
  const out = care.apply(p, rVal, {
    changes: [
      // Missing source -> dropped!
      { kind: "memory", leader: tag(ada.id), text: "Missing source note", why: "No source" },
      // Empty source -> dropped!
      { kind: "memory", leader: tag(ada.id), text: "Empty source note", why: "Empty", source: [] },
      // Invented source -> dropped!
      { kind: "memory", leader: tag(ada.id), text: "Invented source note", why: "Fake", source: ["Q999"] },
      // Guest room source (not issued) -> dropped!
      { kind: "memory", leader: tag(ada.id), text: "Guest source note", why: "Guest", source: ["Q14-F1"] },
      // Mix of valid + invented -> dropped!
      { kind: "god", text: "Mixed source note", why: "Mixed", source: ["Q12-F3", "M-invent"] },
      // Valid changes (must NOT have been crowded out of the 3-change limit by dropped ones!).
      { kind: "memory", leader: tag(ada.id), text: "Keep bottom safe-area inset on 360px drawers", why: "Drawer overlapped Send", source: ["Q12-F3"] },
      { kind: "skill", leader: tag(ada.id), name: "Check mobile drawer", text: "Verify drawer clears bottom bar on 360px.", why: "Failed check", source: ["Q12-T2"] },
      { kind: "god", text: "Put primary actions at the bottom for thumb reach.", why: "Owner corrected", source: [`M-${tag("msg-en-corr01")}`] },
    ],
  })
  eq(out.changes.length, 3, `Only the 3 validly-sourced changes must apply, got: ${JSON.stringify(out.changes)}`)
  need(out.changes[0]!.includes("Quest 12, found by the Angel"), `Changes must show plain source: ${out.changes[0]}`)
  need(out.changes[1]!.includes("Quest 12, task 2 check"), `Changes must show task check source: ${out.changes[1]}`)
  need(out.changes[2]!.includes("your message of 12 June"), `Changes must show chat date source: ${out.changes[2]}`)

  const adaAfter = get("leader", ada.id)!
  const addedMem = adaAfter.memory.find(m => m.text.includes("safe-area"))
  const addedSkill = adaAfter.skills.find(s => s.name === "Check mobile drawer")
  need(!!addedMem && addedMem.from === "Quest 12, found by the Angel", `Leader Memory.from mismatch: ${JSON.stringify(addedMem)}`)
  need(!!addedSkill && addedSkill.from === "Quest 12, task 2 check", `Leader Skill.from mismatch: ${JSON.stringify(addedSkill)}`)

  const godAfter = get("project", p.id)!
  const godNote = godAfter.memory?.find(m => m.text.includes("thumb reach"))
  need(!!godNote && godNote.from === "your message of 12 June", `God Memory.from mismatch: ${JSON.stringify(godNote)}`)

  // Undo restores God memory AND Leader memory & skills!
  save("routine", { ...rVal, state: "done", ended: now + 100, ...out })
  care.undo(rVal.id)
  need(!(get("project", p.id)!.memory ?? []).some(m => m.text.includes("thumb reach")), "Undo must remove God memory note")
  need(!get("leader", ada.id)!.memory.some(m => m.text.includes("safe-area")), "Undo must remove Leader memory note")
  need(!get("leader", ada.id)!.skills.some(s => s.name === "Check mobile drawer"), "Undo must remove Leader skill")
  remove("routine", rVal.id)
}

// 4. Kind "god": alike() dedup, 60-note cap, and NEVER dropping said:true to make room.
{
  // 4a. alike() dedup.
  const baseGodNote: Memory = { id: "gm-1", text: "Always check mobile layout at 360px before shipping.", at: now - 10_000 }
  need(
    lessons.addGodNote([baseGodNote], { id: "gm-dup", text: "Always check the mobile layout at 360px before shipping!", at: now }) === undefined,
    "alike() duplicate must be rejected for God memory",
  )

  // 4b. 59 said:true + 1 normal note (even newer than said:true) -> drops the 1 normal note, keeps all 59 said:true!
  const mixed60: Memory[] = Array.from({ length: 59 }, (_, i) => ({
    id: `gm-said-${i}`,
    text: `Owner rule number ${i} must never be dropped`,
    at: now - (100 - i) * 1_000,
    said: true,
  }))
  mixed60.push({ id: "gm-normal", text: "Temporary observation that can be evicted", at: now - 500 })
  const afterMixed = lessons.addGodNote(mixed60, { id: "gm-new", text: "Brand new lesson about phone menus", from: "Quest 12", at: now })
  need(!!afterMixed && afterMixed.length === 60, `Expected 60 notes after adding, got ${afterMixed?.length}`)
  need(afterMixed.filter(m => m.said).length === 59, "All 59 said:true notes must survive")
  need(!afterMixed.some(m => m.id === "gm-normal"), "The non-said note should have been evicted to make room")
  need(afterMixed.some(m => m.id === "gm-new"), "The new note must be added")

  // 4c. All 60 notes are said:true -> refuses to drop any, returns undefined!
  const allSaid60: Memory[] = Array.from({ length: 60 }, (_, i) => ({
    id: `gm-alls-${i}`,
    text: `Strict owner rule number ${i}`,
    at: now - (100 - i) * 1_000,
    said: true,
  }))
  eq(
    lessons.addGodNote(allSaid60, { id: "gm-overflow", text: "Cannot fit because all 60 are said:true", at: now }),
    undefined,
    "Must never drop a said:true note to make room",
  )

  // 4d. Text clipped to NOTE (300 chars) and secret rejected.
  save("project", { ...get("project", p.id)!, memory: [] })
  const rGod = save("routine", { id: "r-god-len", project: p.id, kind: "improve", state: "running", at: now })
  const godOut = care.apply(get("project", p.id)!, rGod, {
    changes: [
      { kind: "god", text: "Key is sk-live-1234567890abcdef123456", why: "Secret", source: ["Q12"] },
      { kind: "god", text: `Long lesson ${"a".repeat(380)}`, why: "Long", source: ["Q12"] },
    ],
  })
  eq(godOut.changes.length, 1, "Secret God note must be dropped")
  eq(get("project", p.id)!.memory![0]!.text.length, NOTE, "God note must be trimmed to 300 chars")
  remove("routine", rGod.id)
  save("project", { ...get("project", p.id)!, memory: [] })
}

// 5. Kind "folder-skill" proof rule, SKILL.md format (parseSkill + source at end), alreadySeen under another name, folder-off refusal.
{
  const untriedId = `S-${tag("sk-untried-111111")}`
  const provedId = `S-${tag("sk-proved-222222")}`
  const rSkill = save("routine", { id: "r-skill-proof", project: p.id, kind: "improve", state: "running", at: now })

  const out = care.apply(get("project", p.id)!, rSkill, {
    changes: [
      // Unproved: single delivered quest -> dropped!
      { kind: "folder-skill", name: "one-quest", description: "Only one quest", text: "Do step A.", why: "Q12", source: ["Q12"] },
      // Unproved: same delivered quest listed twice -> dropped!
      { kind: "folder-skill", name: "dup-quest", description: "Same quest twice", text: "Do step B.", why: "Q12", source: ["Q12", "Q12"] },
      // Unproved: 1 delivered + 1 stopped quest -> dropped!
      { kind: "folder-skill", name: "stopped-pair", description: "One stopped", text: "Do step C.", why: "Q12+Q13", source: ["Q12", "Q13"] },
      // Unproved: Leader skill with tried === 1 -> dropped!
      { kind: "folder-skill", name: "tried-once", description: "Tried once", text: "Do step D.", why: "Draft", source: [untriedId] },
      // Unproved: chat correction alone -> dropped!
      { kind: "folder-skill", name: "only-chat", description: "Only chat", text: "Do step E.", why: "Chat", source: [`M-${tag("msg-en-corr01")}`] },
      // PROVED #1: Leader skill with tried >= 2 -> ACCEPTED!
      {
        kind: "folder-skill",
        name: "mobile-verify",
        description: "Verify mobile layout at 360px and 390px before shipping",
        text: "## Steps\n\n1. Run `bun run phone`.\n2. Inspect `phone-sheet.png` at 360px and 390px.",
        why: "Proved across multiple quests",
        source: [provedId],
      },
      // PROVED #2: Two distinct delivered quests (Q10 and Q12) -> ACCEPTED!
      {
        kind: "folder-skill",
        name: "health-timeout-check",
        description: "Check server health timeout under heavy load",
        text: "Measure server health check timeouts under heavy load before changing timeouts.",
        why: "Worked on Q10 and Q12",
        source: ["Q10", "Q12"],
      },
    ],
  })

  eq(out.changes.length, 2, `Only the 2 proved folder-skills must become cards, got: ${JSON.stringify(out.changes)}`)
  const card1 = get("message", `suggest-${rSkill.id}-1`)!
  const card2 = get("message", `suggest-${rSkill.id}-2`)!
  need(card1?.suggest?.kind === "skill" && card1.suggest.name === "mobile-verify" && card1.suggest.state === "open", "Card 1 must be open skill card")
  need(card2?.suggest?.kind === "skill" && card2.suggest.name === "health-timeout-check" && card2.suggest.state === "open", "Card 2 must be open skill card")
  need(card1.suggest.from.some(f => f.includes("Mobile verify")), `Card 1 must carry plain source: ${JSON.stringify(card1.suggest.from)}`)
  need(card2.suggest.from.includes("Quest 10") && card2.suggest.from.includes("Quest 12"), `Card 2 must name both delivered quests: ${JSON.stringify(card2.suggest.from)}`)

  // formatSkillMd produces valid SKILL.md accepted by parseSkill, with source at the end!
  const md1 = suggest.formatSkillMd(card1.suggest)
  const parsed1 = home.parseSkill(`skills/${card1.suggest.name}/SKILL.md`, md1)
  need(parsed1.ok, `parseSkill must accept generated SKILL.md: ${!parsed1.ok ? parsed1.error : ""}`)
  need(md1.trimEnd().endsWith(`Source: ${card1.suggest.from.join("; ")}`), `Source must stand at the end of SKILL.md:\n${md1}`)

  // answer("do") refuses plainly when God's folder is off, leaving card open!
  let offErr = ""
  try { await suggest.answer(card1.id, "do") } catch (e) { offErr = e instanceof Error ? e.message : String(e) }
  need(/turned off/i.test(offErr), `Expected folder-off refusal, got: ${offErr}`)
  eq(get("message", card1.id)!.suggest?.state, "open", "Refused skill card must stay open")

  // Decline card1 with "no" -> must NOT come back even under ANOTHER name with the same meaning!
  suggest.answer(card1.id, "no")
  const rAgain = save("routine", { id: "r-skill-again", project: p.id, kind: "improve", state: "running", at: now + 1000 })
  const outAgain = care.apply(get("project", p.id)!, rAgain, {
    changes: [
      {
        kind: "folder-skill",
        name: "phone-layout-audit",
        description: "Check mobile layout at 360px and 390px before shipping",
        text: "Run bun run phone and inspect phone-sheet.png at 360px and 390px.",
        why: "Rephrased under another name",
        source: [provedId],
      },
    ],
  })
  eq(outAgain.changes.length, 0, `Declined skill under another name with same meaning must be dropped: ${JSON.stringify(outAgain.changes)}`)
  eq(outAgain.why, lessons.NOTHING_TO_LEARN, "Run without any accepted lesson must say Nothing new to learn.")
}

// 6. nothing(p, "improve") wakes up on non-quest sources (correction, declined card, undone routine) and sleeps when none are new.
{
  const pClean = save("project", {
    id: "p-clean-gate",
    name: "Clean",
    url: "https://example.invalid/clean.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
  })
  eq(care.nothing(pClean, "improve"), lessons.NOTHING_TO_LEARN, "Fresh project with nothing must say Nothing new to learn.")

  // Add a done improve run at t = now.
  save("routine", { id: "r-done-base", project: pClean.id, kind: "improve", state: "done", at: now, ended: now, changes: [] })
  eq(care.nothing(pClean, "improve"), lessons.NOTHING_TO_LEARN, "Still nothing new after done run.")

  // Add ONLY a chat correction after now (no ended quest!) -> nothing() becomes undefined!
  save("message", { id: "msg-clean-c1", project: pClean.id, from: "you", by: "u-owner", text: "No, I meant keep the logs quiet.", at: now + 5_000 })
  eq(care.nothing(pClean, "improve"), undefined, "New chat correction without any ended quest must allow improve to run.")

  // Another done improve run after the correction -> nothing new again!
  save("routine", { id: "r-done-2", project: pClean.id, kind: "improve", state: "done", at: now + 10_000, ended: now + 10_000, changes: [] })
  eq(care.nothing(pClean, "improve"), lessons.NOTHING_TO_LEARN, "After done run past correction, nothing new again.")

  // Decline a card after now + 10_000 -> nothing() becomes undefined!
  save("message", {
    id: "msg-clean-dec", project: pClean.id, from: "god", text: "Suggestion", asks: false, at: now + 11_000,
    suggest: { key: "servers:only:alpha", kind: "servers", rule: "only", servers: ["alpha"], why: "Test", state: "no", at: now + 12_000 },
  })
  eq(care.nothing(pClean, "improve"), undefined, "New declined card must allow improve to run.")

  // Done run past declined card -> nothing new again!
  save("routine", { id: "r-done-3", project: pClean.id, kind: "improve", state: "done", at: now + 15_000, ended: now + 15_000, changes: [] })
  eq(care.nothing(pClean, "improve"), lessons.NOTHING_TO_LEARN, "After done run past declined card, nothing new again.")

  // Undone routine after now + 15_000 -> nothing() becomes undefined!
  save("routine", { id: "r-clean-und", project: pClean.id, kind: "tidy", state: "undone", at: now + 1_000, ended: now + 1_000, undoneAt: now + 20_000, changes: ["dropped note"] })
  eq(care.nothing(pClean, "improve"), undefined, "New undone routine must allow improve to run.")
}

console.log("All lessons & named-source checks passed.")
