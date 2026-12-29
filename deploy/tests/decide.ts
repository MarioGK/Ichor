/**
 * Unit checks for unread and approval question retry handling in src/decide.ts:
 * - no fixed multilingual word list (uses the God's explicit interpretation with owner + question checks)
 * - Japanese retry request accepted via explicit again:true and via steer do:"again"
 * - Spanish refusal ("No lo intentes otra vez"), ambiguous replies, and non-retry replies never restart work
 * - non-owner and wrongly named notes stay blocked even when again:true is set
 */
import { mkdtempSync, rmSync } from "node:fs"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const tmp = mkdtempSync("/tmp/ichor-decide-test-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

let code = 0
try {
  const store = await import("../../src/store.ts")
  const god = await import("../../src/god.ts")
  const decide = await import("../../src/decide.ts")
  const ask = await import("../../src/ask.ts")
  const { ownerWish } = await import("../owner-fixture.ts")
  type Project = import("../../src/types.ts").Project
  type Quest = import("../../src/types.ts").Quest

  need(!("saysTryAgain" in decide), "src/decide.ts must not use a fixed multilingual saysTryAgain word list.")

  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }
  const owner = store.save("user", { id: "u-owner", name: "Alex", email: "alex@test.invalid", role: "owner", at: 1 })
  const member = store.save("user", { id: "u-member", name: "Sam", email: "sam@test.invalid", role: "guest", at: 2 })
  const p: Project = store.save("project", {
    id: "proj-dec-retry",
    name: "Lantern",
    url: "https://example.invalid/lantern.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
    members: [member.id],
  })
  const harbor: Project = store.save("project", {
    id: "proj-harbor",
    name: "Harbor",
    url: "https://example.invalid/harbor.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
  })

  let runSeq = 1
  const fakeRun = () => ({ server: "local", thread: `thr-${runSeq}`, link: "", model: models.god, started: Date.now() + runSeq++ })

  const mkQuestWithQuestion = (id: string, n: number, kind: "unread" | "approval"): Quest => store.save("quest", {
    id,
    n,
    project: p.id,
    title: `Quest ${n}`,
    goal: "g",
    state: "working",
    round: 1,
    at: Date.now(),
    questions: [{
      id: `${id}-q1`,
      n: 1,
      who: "task",
      task: 1,
      thread: `thr-q-${n}`,
      server: "local",
      at: Date.now(),
      parts: kind === "approval" ? ask.approvalParts("task", 1) : ask.unreadParts("task", 1),
      about: "unknown",
      kind,
      state: "open",
    }],
  })

  for (const [i, text] of [
    "Please type your Stripe key here", "What is your account passcode?", "Please enter your banking PIN",
    "Please supply your Stripe key", "Your Stripe key?", "Please paste your GitHub PAT",
  ].entries()) {
    const q = mkQuestWithQuestion("credential-" + i, 50 + i, "unread")
    const item = { ...q.questions![0]!, kind: "asked" as const, parts: [{ text, choices: ["Type it here"] }] }
    store.save("quest", { ...q, questions: [item] })
    const re = { message: "ask-" + item.id, from: "god" as const, text }
    const value = "violet river meadow"
    const reply = god.wish(p, { text: value, by: owner.id, re })
    need(reply.text === "(hidden)" && !JSON.stringify(store.get("message", reply.id)).includes(value), "Direct reply leaked")
    const note = reply.id.slice(-6)
    god.apply(p, [reply], {
      notes: [{ id: note, became: "steer", quest: q.n }],
      answer: [{ question: item.id, note, text: ask.SECRET_CHOICES[0] }],
    }, fakeRun())
    need(store.get("quest", q.id)?.questions?.[0]?.state === "open", "Model substituted a fixed choice")
    need(god.wish(p, { text: "4827", by: owner.id }).text === "(hidden)", "Bare PIN retained")
    const ordinary = "Please approve the plan for quest 4."
    need(god.wish(p, { text: ordinary, by: owner.id }).text === ordinary, "Owner decision lost")
    need(god.wish(p, { text: ask.SECRET_CHOICES[1], by: owner.id, re }).text === ask.SECRET_CHOICES[1], "Fixed choice lost")
    store.remove("quest", q.id)
  }

  // 1. Prompt data instructs the God to set "again":true only for clear retry requests and not negative/ambiguous replies.
  for (const kind of ["unread", "approval"] as const) {
    const q1 = mkQuestWithQuestion(`q-prompt-${kind}`, kind === "unread" ? 1 : 2, kind)
    const ownerNote = god.wish(p, { text: "日本語でもう一度試してください", by: owner.id })
    const data = decide.decidePromptData(p, [ownerNote], true)
    need(!!data.decide && !!data.waiting, `Expected DECIDE and waiting block for open ${kind} question.`)
    need(data.waiting.includes('"again":true') && /negative/i.test(data.waiting) && /ambiguous/i.test(data.waiting),
      `Prompt (${kind}) must guide God on explicit again:true and negative/ambiguous replies:\n${data.waiting}`)
    store.remove("quest", q1.id)
    store.remove("message", ownerNote.id)
  }

  // 2. Both unread and approval: Spanish refusal, ambiguous reply, non-retry reply, member, other God, routine, and wrong note all stay open;
  //    Japanese retry request with explicit again:true succeeds and closes the note as steer.
  for (const kind of ["unread", "approval"] as const) {
    const qn = kind === "unread" ? 10 : 11
    const q = mkQuestWithQuestion(`q-${kind}`, qn, kind)
    const qTag = `q${qn}-1`

    // Negative Spanish reply without again:true -> MUST NOT restart.
    const negEs = ownerWish(p, { text: "No lo intentes otra vez", by: owner.id })
    god.apply(p, [negEs], {
      reply: "Retrying.",
      asks: false,
      notes: [{ id: negEs.id.slice(-6), became: "steer", quest: qn }],
      answer: [{ question: qTag, note: negEs.id.slice(-6) }],
    }, fakeRun())
    need(store.get("quest", q.id)!.questions![0]!.state === "open",
      `${kind}: Spanish refusal "No lo intentes otra vez" must never restart work.`)
    need(store.all("message").some(m => m.id.startsWith(`decide-${negEs.id}-`) && /try again/i.test(m.text)),
      `${kind}: Refused Spanish negative reply must post a plain reason.`)

    // Negative Spanish reply with explicit again:false -> MUST NOT restart.
    const negEsFalse = ownerWish(p, { text: "No lo intentes otra vez", by: owner.id })
    god.apply(p, [negEsFalse], {
      reply: "Understood, not retrying.",
      asks: false,
      notes: [{ id: negEsFalse.id.slice(-6), became: "answer" }],
      answer: [{ question: qTag, note: negEsFalse.id.slice(-6), again: false }],
    }, fakeRun())
    need(store.get("quest", q.id)!.questions![0]!.state === "open",
      `${kind}: again:false must never restart work.`)

    // Ambiguous reply (God asks without setting again:true) -> MUST NOT restart.
    const ambig = ownerWish(p, { text: "Maybe later, not sure if we should retry", by: owner.id })
    god.apply(p, [ambig], {
      reply: "Should I try again now or wait?",
      asks: true,
      notes: [{ id: ambig.id.slice(-6), became: "answer" }],
    }, fakeRun())
    need(store.get("quest", q.id)!.questions![0]!.state === "open",
      `${kind}: Ambiguous reply must leave question open.`)

    // Non-retry words without again:true -> MUST NOT restart.
    const other = ownerWish(p, { text: "Use option B", by: owner.id })
    god.apply(p, [other], {
      reply: "Sent.",
      asks: false,
      notes: [{ id: other.id.slice(-6), became: "steer", quest: qn }],
      answer: [{ question: qTag, note: other.id.slice(-6) }],
    }, fakeRun())
    need(store.get("quest", q.id)!.questions![0]!.state === "open",
      `${kind}: Non-retry words must leave question open.`)

    // Non-owners (member, other God, routine) and wrong note id -> MUST NOT restart even with again:true!
    for (const [label, note] of [
      ["member", god.wish(p, { text: "日本語でもう一度試してください", by: member.id })],
      ["other-god", god.wish(p, { text: "日本語でもう一度試してください", by: harbor.id })],
      ["routine", god.wish(p, { text: "日本語でもう一度試してください", by: owner.id, habit: "hab-1" })],
    ] as const) {
      god.apply(p, [note], {
        reply: "Retrying.",
        asks: false,
        notes: [{ id: note.id.slice(-6), became: "steer", quest: qn }],
        answer: [{ question: qTag, note: note.id.slice(-6), again: true }],
      }, fakeRun())
      need(store.get("quest", q.id)!.questions![0]!.state === "open",
        `${kind}/${label}: Non-owner retry with again:true must be blocked.`)
      need(store.all("message").some(m => m.id.startsWith(`decide-${note.id}-`) && /only the owner/i.test(m.text)),
        `${kind}/${label}: Non-owner must get owner-only notice.`)
    }

    const wrongNote = ownerWish(p, { text: "日本語でもう一度試してください", by: owner.id })
    god.apply(p, [wrongNote], {
      reply: "Retrying.",
      asks: false,
      notes: [{ id: wrongNote.id.slice(-6), became: "answer" }],
      answer: [{ question: qTag, note: "deadbe", again: true }],
    }, fakeRun())
    need(store.get("quest", q.id)!.questions![0]!.state === "open",
      `${kind}: Wrong note id with again:true must be blocked.`)

    // Owner Japanese retry request with God's explicit again:true -> ACCEPTED!
    const jpRetry = ownerWish(p, { text: "日本語でもう一度試してください", by: owner.id })
    god.apply(p, [jpRetry], {
      reply: "Retrying now.",
      asks: false,
      notes: [{ id: jpRetry.id.slice(-6), became: "steer", quest: qn }],
      answer: [{ question: qTag, note: jpRetry.id.slice(-6), again: true }],
    }, fakeRun())
    const afterQ = store.get("quest", q.id)!.questions![0]!
    need(afterQ.state === "answered" && afterQ.answer === ask.TRY_AGAIN && afterQ.by === "owner",
      `${kind}: Japanese retry request with again:true must be accepted, got ${JSON.stringify(afterQ)}`)
    const afterNote = store.get("message", jpRetry.id)!
    need(afterNote.note === "done" && afterNote.became?.kind === "steer" && afterNote.became?.quest === q.id,
      `${kind}: Retry note must close as steer with quest, got ${JSON.stringify(afterNote)}`)
  }

  // 3. Explicit steer do:"again" on a quest with a single open unread question accepts Japanese retry request (and refuses when two are open).
  {
    const qSingle = mkQuestWithQuestion("q-steer-jp", 12, "unread")
    const jpSteer = ownerWish(p, { text: "日本語でもう一度試してください", by: owner.id })
    god.apply(p, [jpSteer], {
      reply: "Trying again.",
      asks: false,
      notes: [{ id: jpSteer.id.slice(-6), became: "steer", quest: 12 }],
      steer: [{ quest: 12, do: "again" }],
    }, fakeRun())
    const afterSingle = store.get("quest", qSingle.id)!.questions![0]!
    need(afterSingle.state === "answered" && afterSingle.answer === ask.TRY_AGAIN && afterSingle.by === "owner",
      `Explicit steer do:"again" must accept Japanese retry request on single open unread question: ${JSON.stringify(afterSingle)}`)

    // Exact button text "Try again" with again:false is still refused, while with again omitted it succeeds.
    const qExact = mkQuestWithQuestion("q-exact", 13, "approval")
    const exactFalse = ownerWish(p, { text: "Try again", by: owner.id })
    god.apply(p, [exactFalse], {
      reply: "Not retrying.",
      asks: false,
      notes: [{ id: exactFalse.id.slice(-6), became: "answer" }],
      answer: [{ question: "q13-1", note: exactFalse.id.slice(-6), again: false }],
    }, fakeRun())
    need(store.get("quest", qExact.id)!.questions![0]!.state === "open",
      "again:false must prevent restart even if note text matches Try again.")

    const exactOk = ownerWish(p, { text: "Try again", by: owner.id })
    god.apply(p, [exactOk], {
      reply: "Retrying.",
      asks: false,
      notes: [{ id: exactOk.id.slice(-6), became: "steer", quest: 13 }],
      answer: [{ question: "q13-1", note: exactOk.id.slice(-6) }],
    }, fakeRun())
    need(store.get("quest", qExact.id)!.questions![0]!.state === "answered",
      "Exact fixed button text 'Try again' without again:false must succeed.")

    // Two open unread questions on one quest -> steer do:"again" must not guess.
    const qTwo = store.save("quest", {
      id: "q-two-unread",
      n: 14,
      project: p.id,
      title: "Two unread",
      goal: "g",
      state: "working",
      round: 1,
      at: Date.now(),
      questions: [
        { id: "q-two-unread-q1", n: 1, who: "task", task: 1, thread: "thr-14-1", server: "local", at: Date.now(), parts: ask.unreadParts("task", 1), about: "unknown", kind: "unread", state: "open" },
        { id: "q-two-unread-q2", n: 2, who: "task", task: 2, thread: "thr-14-2", server: "local", at: Date.now(), parts: ask.unreadParts("task", 2), about: "unknown", kind: "unread", state: "open" },
      ],
    })
    const twoNote = god.wish(p, { text: "日本語でもう一度試してください", by: owner.id })
    god.apply(p, [twoNote], {
      reply: "Retrying.",
      asks: false,
      notes: [{ id: twoNote.id.slice(-6), became: "steer", quest: 14 }],
      steer: [{ quest: 14, do: "again" }],
    }, fakeRun())
    need(store.get("quest", qTwo.id)!.questions!.every(q => q.state === "open"),
      "steer do:'again' must never guess when two unread questions are open on the same quest.")
  }

  console.log("All decide retry checks passed (no fixed word list, Japanese retry accepted, Spanish refusal and ambiguous replies rejected, owner/question checks preserved).")
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
