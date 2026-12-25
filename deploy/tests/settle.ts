/**
 * Unit checks for src/settle.ts: eligibility (WHEN), quote normalization & source verification,
 * ignoring extra fields in settle answers, one-line chat report & why formatting,
 * prompt contents (no goal/plan/results), owner-note priority, and hold release/expiry.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

if (!process.env.ICHOR_SETTLE_CHILD) {
  const home = mkdtempSync(join(tmpdir(), "ichor-settle-test-"))
  try {
    const res = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        ICHOR_HOME: home,
        T3CODE_HOME: join(home, "t3"),
        ICHOR_TEST: "1",
        ICHOR_SETTLE_CHILD: "1",
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    process.exit(res.exitCode || 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const askMod = await import("../../src/ask.ts")
const { openNeeds, needsYou } = await import("../../src/needs.ts")
const settle = await import("../../src/settle.ts")
const store = await import("../../src/store.ts")
import type { FolderSnapshot } from "../../src/home.ts"
import type { Project, Quest, Question } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}
function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const FORBIDDEN = /\b(t3 code|thread|threads|chat)\b|https?:\/\/|t3:\/\//i

const models: Project["models"] = {
  god: "a/b:medium",
  leader: "a/b:high",
  party: "a/b:medium",
  judge: "a/b:high",
  helper: "a/b:low",
}

const owner = store.save("user", { id: "u-owner", name: "Alex", email: "alex@test.invalid", role: "owner", at: 1 })
const guest = store.save("user", { id: "u-guest", name: "Sam", email: "sam@test.invalid", role: "guest", at: 2 })
const p = store.save("project", {
  id: "proj-settle",
  name: "Lantern",
  url: "https://example.invalid/lantern.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models,
  memory: [{ id: "m1", text: "Always compress nightly archives with zstd level 3.", from: "the owner", at: 10 }],
})
const otherGod = store.save("project", {
  id: "proj-harbor",
  name: "Harbor",
  url: "https://example.invalid/harbor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models,
})
const room = store.save("room", {
  id: "room-1",
  name: "Shared Hall",
  owner: owner.id,
  members: [owner.id, guest.id],
  gods: [p.id],
  at: 10,
})

const ownerNote = store.save("message", {
  id: "m-owner-1",
  project: p.id,
  from: "you",
  by: owner.id,
  text: "Build CSV export and always   use\nsemicolons\tas delimiter.",
  at: 100,
  note: "done",
})
const guestNote = store.save("message", {
  id: "m-guest-1",
  project: p.id,
  from: "you",
  by: guest.id,
  text: "Guest wish.",
  at: 101,
  note: "done",
})
const otherGodNote = store.save("message", {
  id: "m-other-1",
  project: p.id,
  from: "you",
  by: otherGod.id,
  text: "Other god wish.",
  at: 102,
  note: "done",
})
const habitNote = store.save("message", {
  id: "m-habit-1",
  project: p.id,
  from: "you",
  by: owner.id,
  habit: "hab-1",
  text: "Routine wish.",
  at: 103,
  note: "done",
})

const baseQ: Quest = store.save("quest", {
  id: "q-settle-1",
  n: 1,
  project: p.id,
  title: "CSV export",
  goal: "Build CSV export. Always sort rows by descending timestamp.",
  words: [ownerNote.text],
  notes: [ownerNote.id],
  state: "working",
  round: 1,
  at: 200,
})

const baseQuestion: Question = {
  id: "q-settle-1-q1",
  n: 1,
  who: "task",
  task: 1,
  thread: "thr-1",
  server: "alpha",
  at: 300,
  parts: [{ text: "Which delimiter should the CSV export use?", choices: ["Comma", "Semicolon"] }],
  about: "other",
  kind: "asked",
  state: "open",
}

// 1. WHEN / eligibility: canSettle & mayHoldQuestion
eq(settle.canSettle(baseQ, baseQuestion), true, "eligible owner quest with about=other, kind=asked, non-secret")
eq(settle.mayHoldQuestion(baseQ, baseQuestion), settle.settleTiming.holdMs, "mayHoldQuestion returns holdMs")

for (const riskyAbout of ["delete", "money", "keys", "live", "unknown"] as const) {
  eq(settle.canSettle(baseQ, { ...baseQuestion, about: riskyAbout }), false, `about=${riskyAbout} must not be held`)
  eq(settle.mayHoldQuestion(baseQ, { ...baseQuestion, about: riskyAbout }), false, `mayHoldQuestion false for about=${riskyAbout}`)
}
eq(settle.canSettle(baseQ, { ...baseQuestion, secret: true }), false, "secret question must not be held")
eq(settle.canSettle(baseQ, { ...baseQuestion, kind: "unread" }), false, "unread question must not be held")
eq(settle.canSettle(baseQ, { ...baseQuestion, kind: "approval" }), false, "approval question must not be held")
eq(settle.canSettle({ ...baseQ, room: room.id }, baseQuestion), false, "room quest must not be held")
eq(settle.canSettle({ ...baseQ, notes: [guestNote.id] }, baseQuestion), false, "guest note quest must not be held")
eq(settle.canSettle({ ...baseQ, notes: [ownerNote.id, guestNote.id] }, baseQuestion), false, "mixed owner+guest notes quest must not be held")
eq(settle.canSettle({ ...baseQ, notes: [otherGodNote.id] }, baseQuestion), false, "other-god note quest must not be held")
eq(settle.canSettle({ ...baseQ, notes: [habitNote.id] }, baseQuestion), false, "routine note quest must not be held")
eq(settle.canSettle({ ...baseQ, notes: [] }, baseQuestion), false, "quest without notes must not be held")
eq(settle.canSettle({ ...baseQ, notes: ["missing-note-id"] }, baseQuestion), false, "quest with missing note must not be held")
eq(settle.canSettle({ ...baseQ, state: "paused" }, baseQuestion), false, "paused quest must not be held")
eq(settle.canSettle({ ...baseQ, state: "stopped" }, baseQuestion), false, "stopped quest must not be held")
eq(settle.canSettle({ ...baseQ, state: "delivered" }, baseQuestion), false, "delivered quest must not be held")

// 2. Quote normalization & source verification
const folderOn: FolderSnapshot = {
  on: true,
  folder: "lantern",
  general: "All exported dates must use ISO-8601 UTC format.",
  workspace: "Keep table headers in sentence case.",
  skills: [{ name: "deploy", path: "skills/deploy/SKILL.md", description: "Run smoke tests before every release." }],
}
const folderOff: FolderSnapshot = { on: false, skills: [] }

eq(settle.normSpace("  always   use\nsemicolons\tnow  "), "always use semicolons now", "normSpace collapses all whitespace")
eq(
  settle.quoteInSource("quest", "always use semicolons as delimiter", { words: baseQ.words, folder: folderOn, memory: p.memory }),
  true,
  "whitespace-normalized quote in quest words matches",
)
eq(
  settle.quoteInSource("quest", "Always sort rows by descending timestamp.", { words: baseQ.words, folder: folderOn, memory: p.memory }),
  false,
  "quote standing only in quest.goal must be rejected",
)
eq(
  settle.quoteInSource("quest", "   use   semic   ", { words: baseQ.words }),
  false,
  "quote shorter than 12 chars after whitespace normalization must be rejected",
)
eq(
  settle.quoteInSource("folder", "All exported dates must use ISO-8601", { words: baseQ.words, folder: folderOn, memory: p.memory }),
  true,
  "quote in general folder instructions matches",
)
eq(
  settle.quoteInSource("folder", "Keep table headers in sentence case.", { words: baseQ.words, folder: folderOn, memory: p.memory }),
  true,
  "quote in workspace folder instructions matches",
)
eq(
  settle.quoteInSource("folder", "All exported dates must use ISO-8601", { words: baseQ.words, folder: folderOff, memory: p.memory }),
  false,
  "folder quote rejected when folder is off",
)
eq(
  settle.quoteInSource("memory", "compress nightly archives with zstd level 3", { words: baseQ.words, folder: folderOn, memory: p.memory }),
  true,
  "quote in memory matches",
)
eq(
  settle.quoteInSource("memory", "always use semicolons as delimiter", { words: baseQ.words, folder: folderOn, memory: p.memory }),
  false,
  "quote in wrong named source (quest text claimed as memory) must be rejected",
)

// 3. validateSettled accepts valid entry, ignores all other fields, and rejects bad/false/secret entries
const good = settle.validateSettled(
  p,
  baseQ,
  baseQuestion,
  {
    settled: [{ question: "q1-1", text: "Semicolon", from: "quest", quote: "always use semicolons as delimiter" }],
    quests: [{ title: "Ignored", goal: "Ignored" }],
    remember: ["Ignored fact"],
    steer: [{ quest: 1, do: "stop" }],
    save: [{ file: "god/INSTRUCTIONS.md", why: "no", add: "no" }],
    routines: [{ when: "daily", text: "no" }],
    tell: [{ god: "Harbor", text: "no" }],
  },
  folderOn,
)
need(good && good.text === "Semicolon" && good.from === "quest", `Expected valid settled choice, got ${JSON.stringify(good)}`)

eq(
  settle.validateSettled(p, baseQ, baseQuestion, { settled: [] }, folderOn),
  undefined,
  "empty settled list returns undefined",
)
eq(
  settle.validateSettled(
    p,
    baseQ,
    baseQuestion,
    { settled: [{ question: "q1-1", text: "Descending", from: "quest", quote: "Always sort rows by descending timestamp." }] },
    folderOn,
  ),
  undefined,
  "quote only in goal rejected by validateSettled",
)
eq(
  settle.validateSettled(
    p,
    baseQ,
    baseQuestion,
    { settled: [{ question: "q2-1", text: "Semicolon", from: "quest", quote: "always use semicolons as delimiter" }] },
    folderOn,
  ),
  undefined,
  "wrong question tag rejected",
)
eq(
  settle.validateSettled(
    p,
    baseQ,
    baseQuestion,
    { settled: [{ question: "q1-1", text: ["sk", "live", "1234567890abcdef12345678"].join("_"), from: "quest", quote: "always use semicolons as delimiter" }] },
    folderOn,
  ),
  undefined,
  "secret answer text rejected",
)

// 4. Prompt includes question, words, folder, memory, and NEVER quest.goal
const promptText = settle.buildSettlePrompt(p, baseQ, baseQuestion, folderOn)
need(promptText.includes("[q1-1]") && promptText.includes("Which delimiter should the CSV export use?"), "prompt includes question and tag")
need(promptText.includes("semicolons"), "prompt includes owner words")
need(promptText.includes("ISO-8601 UTC format") && promptText.includes("Keep table headers in sentence case."), "prompt includes folder instructions")
need(promptText.includes("zstd level 3"), "prompt includes memory")
need(!promptText.includes("Always sort rows by descending timestamp."), "prompt must NEVER include quest.goal")

// 5. One-line chat message & why formatting have no newlines and no forbidden words
const line = settle.settledLine(baseQ, baseQuestion, "Semicolon\nplease", "quest", "always use semicolons as delimiter")
need(!line.includes("\n"), `settledLine must be one line: ${JSON.stringify(line)}`)
need(line.includes("Quest 1:") && line.includes("Semicolon please") && line.includes("always use semicolons as delimiter"), `settledLine missing parts: ${line}`)
need(!FORBIDDEN.test(line), `settledLine contains forbidden words: ${line}`)
const why = settle.settledWhy("folder", "All exported dates must use ISO-8601 UTC format.")
need(!why.includes("\n") && why.includes("ISO-8601 UTC format") && !FORBIDDEN.test(why), `settledWhy invalid: ${why}`)

// 6. hasPendingOwnerNote: owner open note returns true; guest/failed/done notes return false
eq(settle.hasPendingOwnerNote(p), false, "no pending owner note initially")
const openGuest = store.save("message", { id: "m-g-open", project: p.id, room: room.id, from: "you", by: guest.id, text: "Hi", at: 400, note: "open", missed: 0 })
eq(settle.hasPendingOwnerNote(p), false, "guest open note does not block settle")
store.save("message", { ...openGuest, note: "done" })

const openOwner = store.save("message", { id: "m-o-open", project: p.id, from: "you", by: owner.id, text: "Check this", at: 401, note: "open", missed: 0 })
eq(settle.hasPendingOwnerNote(p), true, "open owner note takes priority")
store.save("message", { ...openOwner, missed: 3, state: "failed" })
eq(settle.hasPendingOwnerNote(p), false, "permanently failed owner note does not block settle forever")
store.save("message", { ...openOwner, note: "done", missed: 0, state: undefined })

// 7. recordQuestion holds eligible question, then expireHeldQuestions releases after hold and triggers ask-... + needsYou + openNeeds
const origHold = settle.settleTiming.holdMs
settle.settleTiming.holdMs = 5_000
const rec = askMod.recordQuestion(baseQ, {
  who: "task",
  task: 1,
  run: { server: "alpha", thread: "thr-hold-1", link: "", model: models.party, started: Date.now() },
  parts: [{ text: "Which delimiter?", choices: ["Comma", "Semicolon"] }],
  about: "other",
  kind: "asked",
})
need(rec.created && typeof rec.question.hold === "number", "eligible question must be held via setMayHold hook")
need(!store.get("message", `ask-${rec.question.id}`), "held question must not post ask-... message yet")
eq(needsYou(rec.quest, rec.question.at), false, "held question must not trigger needsYou yet")

settle.expireHeldQuestions(rec.quest, rec.question.hold! + 1)
const afterExp = store.get("quest", baseQ.id)!
eq(afterExp.questions![0]!.hold, undefined, "expired hold cleared")
need(!!store.get("message", `ask-${rec.question.id}`), "expired hold posts ask-... message")
eq(needsYou(afterExp, rec.question.hold! + 1), true, "expired hold triggers needsYou")
const needsList = openNeeds({
  quests: [afterExp],
  messages: store.all("message"),
  projects: store.all("project"),
  rooms: store.all("room"),
  users: store.all("user"),
})
need(needsList.some(n => n.kind === "question" && n.quest === baseQ.id), `openNeeds must include released question: ${JSON.stringify(needsList)}`)

settle.settleTiming.holdMs = origHold
console.log("All settle unit checks passed.")
