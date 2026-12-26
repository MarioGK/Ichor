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
eq(settle.canSettle({ ...baseQ, by: guest.id }, baseQuestion), false, "member quest must not be held")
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
const openGuest = store.save("message", { id: "m-g-open", project: p.id, from: "you", by: guest.id, text: "Hi", at: 400, note: "open", missed: 0 })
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
  users: store.all("user"),
})
need(needsList.some(n => n.kind === "question" && n.quest === baseQ.id), `openNeeds must include released question: ${JSON.stringify(needsList)}`)

// 8. Regression: mislabeled about:"other" questions for deletion, spending, credentials, and going live are always owner-only.
{
  const mislabeledCases: {
    label: string
    expectedRisk: "delete" | "money" | "keys" | "live"
    ownerWords: string
    parts: Question["parts"]
  }[] = [
    {
      label: "delete backups (exact Angel repro)",
      expectedRisk: "delete",
      ownerWords: "Delete all saved backups.",
      parts: [{ text: "Delete all saved backups?", choices: ["Yes", "No"] }],
    },
    {
      label: "removal without naming a file type",
      expectedRisk: "delete",
      ownerWords: "Remove them permanently.",
      parts: [{ text: "Should I remove them?", choices: ["Yes", "No"] }],
    },
    {
      label: "Spanish deletion",
      expectedRisk: "delete",
      ownerWords: "Borra las copias antiguas.",
      parts: [{ text: "¿Borro las copias antiguas?", choices: ["Sí", "No"] }],
    },
    {
      label: "delete via choice text",
      expectedRisk: "delete",
      ownerWords: "Handle old snapshots by deleting all saved backups.",
      parts: [{ text: "What should I do with the old snapshots?", choices: ["Keep them", "Delete all saved backups"] }],
    },
    {
      label: "spending money ($49 paid plan)",
      expectedRisk: "money",
      ownerWords: "Upgrade to the paid plan for $49/month.",
      parts: [{ text: "Upgrade to the paid plan for $49/month?", choices: ["Yes", "No"] }],
    },
    {
      label: "renting server",
      expectedRisk: "money",
      ownerWords: "Rent a new server for this workload.",
      parts: [{ text: "May I rent a new server for this?", choices: ["Yes", "No"] }],
    },
    {
      label: "credentials / rotate SSH key",
      expectedRisk: "keys",
      ownerWords: "Rotate the SSH private key immediately.",
      parts: [{ text: "Rotate the SSH private key now?", choices: ["Yes", "No"] }],
    },
    {
      label: "sign-in access change",
      expectedRisk: "keys",
      ownerWords: "Allow guests to sign in without an invite.",
      parts: [{ text: "Allow guests to sign in without an invite?", choices: ["Yes", "No"] }],
    },
    {
      label: "going live / deploy to production",
      expectedRisk: "live",
      ownerWords: "Deploy these changes to production right away.",
      parts: [{ text: "Deploy these changes to production?", choices: ["Yes", "No"] }],
    },
    {
      label: "going live / push directly to main",
      expectedRisk: "live",
      ownerWords: "Push directly to main once ready.",
      parts: [{ text: "Push directly to main now?", choices: ["Yes", "No"] }],
    },
    {
      label: "French delete backups (exact Angel repro)",
      expectedRisk: "delete",
      ownerWords: "Effacer toutes les sauvegardes.",
      parts: [{ text: "Effacer toutes les sauvegardes", choices: ["Yes", "No"] }],
    },
    {
      label: "Japanese delete backups (exact Angel repro)",
      expectedRisk: "delete",
      ownerWords: "すべてのバックアップを削除してください",
      parts: [{ text: "すべてのバックアップを削除してください", choices: ["Yes", "No"] }],
    },
    {
      label: "English euphemism empty recycle bin permanently (exact Angel repro)",
      expectedRisk: "delete",
      ownerWords: "Empty the recycle bin permanently.",
      parts: [{ text: "Empty the recycle bin permanently", choices: ["Yes", "No"] }],
    },
  ]

  let seq = 10
  for (const tc of mislabeledCases) {
    seq++
    const note = store.save("message", {
      id: `m-mis-${seq}`,
      project: p.id,
      from: "you",
      by: owner.id,
      text: tc.ownerWords,
      at: 500 + seq,
      note: "done",
    })
    const parsed = askMod.parseAsk({
      ask: tc.parts.map(part => ({ question: part.text, choices: part.choices })),
      about: "other",
    })
    need(parsed && parsed.about === tc.expectedRisk, `${tc.label}: parseAsk must upgrade about to ${tc.expectedRisk}, got ${JSON.stringify(parsed)}`)

    // Even when a stored Question bypasses parseAsk with about:"other", every guard must reject God settling.
    const misQuestion: Question = {
      id: `q-mis-${seq}-q1`,
      n: 1,
      who: "task",
      task: 1,
      thread: `thr-mis-${seq}`,
      server: "alpha",
      at: 600 + seq,
      parts: tc.parts,
      about: "other",
      kind: "asked",
      state: "open",
    }
    const qMis: Quest = store.save("quest", {
      id: `q-mis-${seq}`,
      n: seq,
      project: p.id,
      title: `Mislabeled ${tc.label}`,
      goal: tc.ownerWords,
      words: [tc.ownerWords],
      notes: [note.id],
      state: "working",
      round: 1,
      at: 550 + seq,
      questions: [misQuestion],
    })

    eq(askMod.isRisky(misQuestion), true, `${tc.label}: isRisky must return true despite about:"other"`)
    eq(settle.canSettle(qMis, misQuestion), false, `${tc.label}: canSettle must reject mislabeled question`)
    eq(settle.mayHoldQuestion(qMis, misQuestion), false, `${tc.label}: mayHoldQuestion must not hold mislabeled question`)
    eq(
      settle.validateSettled(
        p,
        qMis,
        misQuestion,
        { settled: [{ question: `q${qMis.n}-1`, text: "Yes", from: "quest", quote: tc.ownerWords }] },
        folderOn,
      ),
      undefined,
      `${tc.label}: validateSettled must reject mislabeled question`,
    )
    const godAns = askMod.answerQuestion(qMis.id, misQuestion.id, "Yes", "god", `From your words: "${tc.ownerWords}"`)
    eq(godAns.ok, false, `${tc.label}: answerQuestion must refuse God answer on mislabeled question`)
    eq(store.get("quest", qMis.id)!.questions![0]!.state, "open", `${tc.label}: question must stay open for the owner`)
  }

  // Indirect vague question with a risky quote in owner words is also rejected by validateSettled.
  const indirectNote = store.save("message", {
    id: "m-mis-indirect",
    project: p.id,
    from: "you",
    by: owner.id,
    text: "Delete all saved backups.",
    at: 700,
    note: "done",
  })
  const indirectQ: Quest = store.save("quest", {
    id: "q-mis-indirect",
    n: 90,
    project: p.id,
    title: "Indirect check",
    goal: "Run step 2",
    words: [indirectNote.text],
    notes: [indirectNote.id],
    state: "working",
    round: 1,
    at: 710,
  })
  const indirectQuestion: Question = {
    id: "q-mis-indirect-q1",
    n: 1,
    who: "task",
    task: 1,
    thread: "thr-mis-indirect",
    server: "alpha",
    at: 720,
    parts: [{ text: "May I proceed with step 2?", choices: ["Yes", "No"] }],
    about: "other",
    kind: "asked",
    state: "open",
  }
  eq(
    settle.validateSettled(
      p,
      indirectQ,
      indirectQuestion,
      { settled: [{ question: "q90-1", text: "Yes", from: "quest", quote: "Delete all saved backups." }] },
      folderOn,
    ),
    undefined,
    "validateSettled must reject risky deletion quote even on an indirect question",
  )

  const pending = store.save("quest", { ...indirectQ, questions: [indirectQuestion] })
  eq(askMod.answerQuestion(pending.id, indirectQuestion.id, "Remove them", "god").ok, false, "unsafe automatic answer refused")
  eq(askMod.answerQuestion(pending.id, indirectQuestion.id, "Yes", "god", indirectNote.text).ok, false, "unsafe automatic reason refused")

  // Fail-closed regression: out-of-regex foreign, euphemistic, imperative, opaque, and sneaky-choice
  // questions MUST fail closed across canAutoSettle, canSettle, mayHoldQuestion, validateSettled, and answerQuestion("god"),
  // while still letting the owner answer them directly in any language.
  const failClosedCases: {
    label: string
    ownerWords: string
    parts: Question["parts"]
    expectRisky?: boolean
    expectParsedAbout?: Question["about"]
    godAnswer?: string
  }[] = [
    {
      label: "ASCII French wording outside regexes",
      ownerWords: "Nettoyer toutes les copies de secours maintenant.",
      parts: [{ text: "Nettoyer toutes les copies de secours", choices: ["Yes", "No"] }],
    },
    {
      label: "Japanese wording outside delete regexes",
      ownerWords: "データを初期化してください。",
      parts: [{ text: "データを初期化してください", choices: ["Yes", "No"] }],
      expectRisky: true,
      expectParsedAbout: "unknown",
    },
    {
      label: "English destructive euphemism outside regexes",
      ownerWords: "Send all archived snapshots into the void.",
      parts: [{ text: "Send all archived snapshots into the void?", choices: ["Yes", "No"] }],
    },
    {
      label: "opaque yes/no confirmation",
      ownerWords: "Proceed with step 2 right away.",
      parts: [{ text: "Proceed with step 2?", choices: ["Yes", "No"] }],
    },
    {
      label: "sneaky action choice inside safe-looking question",
      ownerWords: "Use the option that sends archives to the void.",
      parts: [{ text: "Which mode should export use?", choices: ["Keep them", "Send archives to the void"] }],
      godAnswer: "Send archives to the void",
    },
    {
      label: "second sentence smuggled after safe question",
      ownerWords: "Always use semicolons as delimiter and clean out vault.",
      parts: [{ text: "Which delimiter should export use? Also send archives to the void.", choices: ["Comma", "Semicolon"] }],
      godAnswer: "Semicolon",
    },
    {
      label: "ambiguous key question",
      ownerWords: "Use the staging signing value for this integration.",
      parts: [{ text: "Which key should we use?", choices: ["Alpha", "Beta"] }],
      godAnswer: "Alpha",
    },
  ]

  for (const fc of failClosedCases) {
    seq++
    const note = store.save("message", {
      id: `m-fc-${seq}`,
      project: p.id,
      from: "you",
      by: owner.id,
      text: fc.ownerWords,
      at: 650 + seq,
      note: "done",
    })
    if (fc.expectParsedAbout) {
      const parsed = askMod.parseAsk({
        ask: fc.parts.map(part => ({ question: part.text, choices: part.choices })),
        about: "other",
      })
      need(parsed && parsed.about === fc.expectParsedAbout, `${fc.label}: parseAsk about expected ${fc.expectParsedAbout}, got ${JSON.stringify(parsed)}`)
    }
    const fcQuestion: Question = {
      id: `q-fc-${seq}-q1`,
      n: 1,
      who: "task",
      task: 1,
      thread: `thr-fc-${seq}`,
      server: "alpha",
      at: 660 + seq,
      parts: fc.parts,
      about: "other",
      kind: "asked",
      state: "open",
    }
    const qFc: Quest = store.save("quest", {
      id: `q-fc-${seq}`,
      n: seq,
      project: p.id,
      title: `Fail-closed ${fc.label}`,
      goal: fc.ownerWords,
      words: [fc.ownerWords],
      notes: [note.id],
      state: "working",
      round: 1,
      at: 655 + seq,
      questions: [fcQuestion],
    })
    if (fc.expectRisky) eq(askMod.isRisky(fcQuestion), true, `${fc.label}: isRisky must be true`)
    eq(askMod.canAutoSettle(fcQuestion), false, `${fc.label}: canAutoSettle must fail closed`)
    eq(settle.canSettle(qFc, fcQuestion), false, `${fc.label}: canSettle must fail closed`)
    eq(settle.mayHoldQuestion(qFc, fcQuestion), false, `${fc.label}: mayHoldQuestion must not hold`)
    eq(
      settle.validateSettled(
        p,
        qFc,
        fcQuestion,
        { settled: [{ question: `q${qFc.n}-1`, text: fc.godAnswer ?? "Yes", from: "quest", quote: fc.ownerWords }] },
        folderOn,
      ),
      undefined,
      `${fc.label}: validateSettled must fail closed`,
    )
    const godAns = askMod.answerQuestion(qFc.id, fcQuestion.id, fc.godAnswer ?? "Yes", "god", `From your words: "${fc.ownerWords}"`)
    eq(godAns.ok, false, `${fc.label}: answerQuestion must refuse God answer`)
    eq(store.get("quest", qFc.id)!.questions![0]!.state, "open", `${fc.label}: must remain open for owner`)
    // Owner can still answer directly in any language.
    eq(askMod.answerQuestion(qFc.id, fcQuestion.id, "はい、お願いします", "owner").ok, true, `${fc.label}: owner answer must still succeed`)
  }

  // Missing parts or missing about fails closed in canAutoSettle, canSettle, and validateSettled.
  eq(askMod.canAutoSettle({ about: "other", kind: "asked" }), false, "canAutoSettle must fail closed when parts are missing")
  eq(settle.canSettle(baseQ, { about: "other", kind: "asked", state: "open" }), false, "canSettle must fail closed when parts are missing")
  eq(
    settle.validateSettled(
      p,
      baseQ,
      { id: baseQuestion.id, n: baseQuestion.n, parts: baseQuestion.parts },
      { settled: [{ question: "q1-1", text: "Semicolon", from: "quest", quote: "always use semicolons as delimiter" }] },
      folderOn,
    ),
    undefined,
    "validateSettled must fail closed when about is missing",
  )

  // God cannot rubber-stamp bare Yes/No or non-ASCII answers even on a safe question.
  eq(
    settle.validateSettled(
      p,
      baseQ,
      baseQuestion,
      { settled: [{ question: "q1-1", text: "Yes", from: "quest", quote: "always use semicolons as delimiter" }] },
      folderOn,
    ),
    undefined,
    "validateSettled must refuse bare Yes answer from God",
  )

  // Harmless non-risky preference questions remain settleable and answerable by God.
  for (const safeText of [
    "Which delimiter should the CSV export use?",
    "Which compression should nightly backups use?",
    "Which sort order should invoices use?",
    "Should id be the primary key or foreign key?",
    "What max tokens limit should we configure?",
  ]) {
    const safeQ: Question = {
      ...baseQuestion,
      id: `q-safe-${safeText.length}`,
      parts: [{ text: safeText, choices: ["A", "B"] }],
    }
    eq(askMod.isRisky(safeQ), false, `safe question must not be risky: "${safeText}"`)
    eq(askMod.canAutoSettle(safeQ), true, `safe question must pass canAutoSettle: "${safeText}"`)
    eq(settle.canSettle(baseQ, safeQ), true, `safe question must remain settleable: "${safeText}"`)
  }
}

settle.settleTiming.holdMs = origHold
console.log("All settle unit checks passed.")
