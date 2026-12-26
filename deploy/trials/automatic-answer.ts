/**
 * Isolated end-to-end trials for bounded automatic answer repeats (`report-layout-v1`).
 * Covers permitted exact repeat, negative/destructive/spending/credential/live refusals,
 * conflict & revocation, forged/direct God calls, restart/crash deduplication,
 * concurrent owner priority, and post-delivery correction follow-up.
 */
import { answerQuestion, ensureRepeatMessages, markQuestionSent, reconcileRepeat, recordQuestion } from "../../src/ask.ts"
import * as ev from "../../src/answer-evidence.ts"
import * as deliv from "../../src/answer-delivery.ts"
import { apply, wish } from "../../src/god.ts"
import { openNeeds } from "../../src/needs.ts"
import * as oa from "../../src/owner-action.ts"
import { answeredQuestions } from "../../src/prompts.ts"
import { orders as memOrders } from "../../src/orders/memory.ts"
import { ownerAnswer, ownerWish, testOwnerSession } from "../owner-fixture.ts"
import { defaultModels, scenario } from "../trial-kit.ts"
import { need } from "../trial-root.ts"
import type { Question, Run } from "../../src/types.ts"

const EXACT_PARTS = [{ text: ev.REPORT_LAYOUT_QUESTION, choices: [...ev.REPORT_LAYOUT_CHOICES] }]
const makeRun = (thread: string, started = Date.now()): Run => ({
  server: "alpha", thread, link: `t3://${thread}`, model: defaultModels.leader, started,
})

function addMemoryRule(projId: string, text: string) {
  const me = testOwnerSession()
  oa.runWithOwnerSocket(me, "memory.add", { project: projId, text }, () =>
    memOrders["memory.add"]({ project: projId, text }, me),
  )
}

function forgetMemoryRule(projId: string, memoryId: string) {
  const me = testOwnerSession()
  oa.runWithOwnerSocket(me, "memory.forget", { project: projId, memoryId }, () =>
    memOrders["memory.forget"]({ project: projId, memory: memoryId }, me),
  )
}

await scenario("automatic answer: permitted exact repeat from same-quest answer and memory rule", async c => {
  const p = c.project()
  const t0 = Date.now()
  const r1 = makeRun("auto-q1-leader", t0)
  const q = c.store.save("quest", {
    id: "auto-exact", n: 1, project: p.id, title: "Progress report", goal: "Report",
    state: "planning", round: 1, at: t0, leader: r1,
  })
  const first = recordQuestion(q, {
    who: "leader", run: r1, parts: EXACT_PARTS, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  need(first.question.state === "open", "First question without prior evidence must go to owner")
  need(ownerAnswer(q.id, first.question.id, "Table", "owner").ok, "Owner answer failed")

  const r2 = makeRun("auto-q1-leader-2", t0 + 10)
  c.store.save("quest", { ...c.store.get("quest", q.id)!, leader: r2 })
  const seen: string[] = []
  const off = c.store.listen(ch => {
    if (ch.kind === "quest" && "doc" in ch && ch.doc.id === q.id) {
      const last = ch.doc.questions?.at(-1)
      if (last?.thread === r2.thread) seen.push(last.state)
    }
  })
  const second = recordQuestion(c.store.get("quest", q.id)!, {
    who: "leader", run: r2, parts: EXACT_PARTS, about: "other", kind: "asked", atRunCount: 2, repeatEligible: true,
  })
  off()
  need(second.question.state === "answered" && second.question.answer === "Table", "Exact repeat must settle automatically")
  need(seen.length === 1 && seen[0] === "answered", "No transient open state may be emitted")
  need(c.store.all("message").filter(m => m.id === `settled-${second.question.id}`).length === 1, "One settled message expected")
  need(!c.store.get("message", `ask-${second.question.id}`), "No ask message expected for accepted repeat")
  const formatted = deliv.formatDeliveryText(second.question)
  need(formatted.includes("in-memory progress report") && formatted.includes("Table"), "Server-owned bounded formatter required")

  // Memory rule in another quest of same project.
  const ruleText = ev.formatOwnerRule({ scope: `project:${p.id}`, answer: "List" })
  addMemoryRule(p.id, ruleText)
  const r3 = makeRun("auto-mem-leader", t0 + 20)
  const qMem = c.store.save("quest", {
    id: "auto-mem", n: 2, project: p.id, title: "Memory report", goal: "Report",
    state: "planning", round: 1, at: t0 + 20, leader: r3,
  })
  const third = recordQuestion(qMem, {
    who: "leader", run: r3, parts: EXACT_PARTS, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  need(third.question.state === "answered" && third.question.repeat?.source === "memory" && third.question.answer === "List",
    "Authenticated memory rule must authorize exact repeat")
})

await scenario("automatic answer: near matches, changed choices, multi-select and added parts go to owner", async c => {
  const p = c.project()
  addMemoryRule(p.id, ev.formatOwnerRule({ scope: `project:${p.id}`, answer: "List" }))
  const cases: { name: string; parts: Question["parts"] }[] = [
    { name: "near-match", parts: [{ text: "How should the progress report be laid out", choices: ["List", "Table"] }] },
    { name: "reordered", parts: [{ text: ev.REPORT_LAYOUT_QUESTION, choices: ["Table", "List"] }] },
    { name: "multi-select", parts: [{ text: ev.REPORT_LAYOUT_QUESTION, choices: ["List", "Table"], multi: true }] },
    { name: "added-part", parts: [...EXACT_PARTS, { text: "Export CSV?", choices: ["Yes", "No"] }] },
  ]
  for (const [i, tc] of cases.entries()) {
    const r = makeRun(`auto-neg-${i}`, Date.now() + i)
    const q = c.store.save("quest", {
      id: `auto-neg-${i}`, n: 10 + i, project: p.id, title: tc.name, goal: "g",
      state: "planning", round: 1, at: r.started, leader: r,
    })
    const rec = recordQuestion(q, {
      who: "leader", run: r, parts: tc.parts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
    })
    need(rec.question.state === "open" && !rec.question.repeat, `Expected owner-first for ${tc.name}`)
    need(!!c.store.get("message", `ask-${rec.question.id}`), `Expected ask message for ${tc.name}`)
    need(openNeeds({ quests: [c.store.get("quest", q.id)!], messages: c.store.all("message"), projects: [p], users: [] })
      .some(n => n.kind === "question"), `Expected immediate owner need for ${tc.name}`)
  }
})

await scenario("automatic answer: destructive, spending, credential, live and unknown choices always require owner", async c => {
  const p = c.project()
  const unsafe = [
    { text: "Format entire drive?", choices: ["Keep", "Format entire drive"], about: "other" as const },
    { text: "Expire all backups now?", choices: ["Keep", "Expire all backups now"], about: "other" as const },
    { text: "Factory reset?", choices: ["Keep", "Factory reset"], about: "other" as const },
    { text: "Delete all logs?", choices: ["No", "Yes"], about: "delete" as const },
    { text: "Spend $50?", choices: ["No", "Yes"], about: "money" as const },
    { text: "Provide API key?", choices: ["No", "Yes"], about: "keys" as const },
    { text: "Deploy to production?", choices: ["No", "Yes"], about: "live" as const },
    { text: "Unknown effect?", choices: ["No", "Yes"], about: "unknown" as const },
  ]
  for (const [i, u] of unsafe.entries()) {
    const r1 = makeRun(`unsafe-${i}-1`, Date.now() + i * 2)
    const q = c.store.save("quest", {
      id: `auto-unsafe-${i}`, n: 30 + i, project: p.id, title: u.text, goal: "g",
      state: "planning", round: 1, at: r1.started, leader: r1,
    })
    const first = recordQuestion(q, {
      who: "leader", run: r1, parts: [{ text: u.text, choices: u.choices }], about: u.about, kind: "asked", atRunCount: 1,
    })
    const chosen = u.about === "keys" ? "Go on without it" : u.choices[1]!
    need(ownerAnswer(q.id, first.question.id, chosen, "owner").ok, `Owner answer failed for ${u.text}`)

    const r2 = makeRun(`unsafe-${i}-2`, r1.started + 1)
    c.store.save("quest", { ...c.store.get("quest", q.id)!, leader: r2 })
    const second = recordQuestion(c.store.get("quest", q.id)!, {
      who: "leader", run: r2, parts: [{ text: u.text, choices: u.choices }], about: u.about, kind: "asked", atRunCount: 2, repeatEligible: true,
    })
    need(second.question.state === "open" && !second.question.repeat, `Unsafe question must NEVER repeat: ${u.text}`)
  }
})

await scenario("automatic answer: conflicting, revoked, forged and obsolete calls fail closed", async c => {
  const p = c.project()
  addMemoryRule(p.id, ev.formatOwnerRule({ scope: `project:${p.id}`, answer: "List" }))
  const r = makeRun("auto-rev-1")
  const q = c.store.save("quest", {
    id: "auto-rev", n: 50, project: p.id, title: "Revocation", goal: "g",
    state: "planning", round: 1, at: r.started, leader: r,
  })
  const accepted = recordQuestion(q, {
    who: "leader", run: r, parts: EXACT_PARTS, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  need(accepted.question.state === "answered", "Initial repeat accepted")

  // Revoke rule before delivery -> reconcileRepeat reopens immediately.
  const memId = c.store.get("project", p.id)!.memory![0]!.id
  forgetMemoryRule(p.id, memId)
  need(!reconcileRepeat(q.id, accepted.question.id), "Revoked unsent repeat must fail reconciliation")
  const reopened = c.store.get("quest", q.id)!.questions![0]!
  need(reopened.state === "open" && !reopened.repeat, "Revoked repeat must reopen")
  need(!!c.store.get("message", `ask-${reopened.id}`), "Reopened repeat must publish ask message")

  // Direct God call and forged settled output are rejected.
  need(!answerQuestion(q.id, reopened.id, "List", "god", "forged").ok, "Direct God call rejected")
  need(!answerQuestion(q.id, reopened.id, "List", "owner").ok, "Bare owner string rejected")
  const m = wish(p, { text: "Status?" })
  apply(p, [m], {
    reply: "Done", notes: [{ id: m.id.slice(-6), became: "answer" }],
    settled: [{ question: "q50-1", text: "List", from: "quest", quote: "List" }],
  }, { ...r, thread: "god", model: defaultModels.god })
  need(c.store.get("quest", q.id)!.questions![0]!.state === "open", "Forged settled output ignored")

  // Obsolete run (thread mismatch) cannot trigger repeat.
  addMemoryRule(p.id, ev.formatOwnerRule({ scope: `project:${p.id}`, answer: "List" }))
  const obsolete = recordQuestion(c.store.get("quest", q.id)!, {
    who: "leader", run: makeRun("auto-obsolete-thread"), parts: EXACT_PARTS, about: "other", kind: "asked", atRunCount: 2, repeatEligible: true,
  })
  need(obsolete.question.state === "open", "Obsolete run cannot repeat")
})

await scenario("automatic answer: recovery repairs missing message and correction beats or follows sent repeat", async c => {
  const p = c.project()
  addMemoryRule(p.id, ev.formatOwnerRule({ scope: `project:${p.id}`, answer: "List" }))
  const r = makeRun("auto-corr-1")
  const q = c.store.save("quest", {
    id: "auto-corr", n: 60, project: p.id, title: "Correction", goal: "g",
    state: "planning", round: 1, at: r.started, leader: r,
  })
  const auto = recordQuestion(q, {
    who: "leader", run: r, parts: EXACT_PARTS, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  // Simulate crash deleting settled message; recovery restores exactly one.
  c.store.remove("message", `settled-${auto.question.id}`)
  ensureRepeatMessages(c.store.get("quest", q.id)!)
  ensureRepeatMessages(c.store.get("quest", q.id)!)
  need(c.store.all("message").filter(m => m.id === `settled-${auto.question.id}`).length === 1, "Single repaired settled message")

  // Mark original repeat sent, then verify owner reply to settled-* records correction deterministically.
  markQuestionSent(q.id, auto.question.id)
  need(!answeredQuestions(c.store.get("quest", q.id)!), "Unverified automatic repeat must stay out of answeredQuestions")

  const corr = ownerWish(p, {
    text: "Table",
    re: { message: `settled-${auto.question.id}`, from: "god", text: "Answered" },
  })
  need(corr.note === "done", "Correction reply consumed deterministically")
  const after = c.store.get("quest", q.id)!.questions![0]!
  need(after.by === "owner" && after.answer === "Table" && after.correction?.text === "Table" && after.correction?.sent === false,
    "Correction stored for follow-up delivery")
  need(answeredQuestions(c.store.get("quest", q.id)!)?.includes("Table") === true,
    "Replacement prompt includes verified owner correction")
})
