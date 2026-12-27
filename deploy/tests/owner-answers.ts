/** The pre-quest revision exposes needsYou but has no agent question module. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Question } from "../../src/types.ts"
import { project } from "../made-up.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-owner-answers-"))
try {
  process.env.ICHOR_HOME = home
  process.env.ICHOR_TEST = "1"
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  const store = await import("../../src/store.ts")
  const { needsYou } = await import("../../src/needs.ts")
  const at = Date.now()
  const question: Question = {
    id: "owner-q1", n: 1, who: "leader", thread: "leader", server: "alpha", at,
    parts: [{ text: "Which color?", choices: ["Blue", "Gold"] }],
    kind: "asked", about: "other", state: "open",
  }
  const q = store.save("quest", {
    id: "owner", n: 1, project: project.id, title: "Palette", goal: "Choose", state: "working",
    round: 1, at, questions: [question],
  })
  assert.equal(needsYou({ ...q, questions: [] }), false, "Work alone needs no owner action")
  assert.equal(needsYou(q), true, "An open agent question must immediately need the owner")
  const { answerQuestion, ensureOpenMessages, openQuestions, parseAsk, SECRET_CHOICES } = await import("../../src/ask.ts")
  const { ownerAnswer } = await import("../owner-fixture.ts")
  assert.equal(ownerAnswer(q.id, question.id, "Blue").ok, false,
    "Even the authenticated owner cannot answer without the original workspace")
  assert.equal(store.get("quest", q.id)?.questions?.[0]?.state, "open")
  store.save("project", project)
  let writes = 0
  const unlisten = store.listen(() => { writes++ })
  for (const by of ["god", "guest", undefined, null]) {
    assert.equal(answerQuestion(q.id, question.id, "Blue", by as "god", "Use Blue").ok, false,
      "Only the owner can answer an ordinary choice")
  }
  assert.equal(answerQuestion(q.id, question.id, "Blue", "owner").ok, false,
    "Bare owner string without authenticated action must be rejected")
  assert.equal(writes, 0)
  unlisten()
  const legacy = { ...question, hold: at + 60_000 }
  const held = store.save("quest", { ...q, questions: [legacy] })
  assert.equal(needsYou(held), true, "A legacy hold must not hide the question")
  assert.equal(openQuestions().length, 1)
  ensureOpenMessages(held)
  ensureOpenMessages(held)
  assert.equal(store.all("message").length, 1)
  for (const text of [
    "Please type your Stripe key here", "What is your account passcode?", "Please enter your banking PIN",
    "Paste the wallet seed phrase", "Enter the OTP", "Enter the code sent to your phone",
    "Enter your password last", "Paste your password reset token", "For the API key rotation, enter your current API key",
    "Which password policy should we use? Also provide your password.",
    "Should we add a login, and please send your password?",
    "Please paste your password reset link",
    "Should we rotate API keys monthly, and can you paste your current API key?",
    "How long should password reset links last, and what is your password reset code?",
    "Should we change the password policy; your password reset link?",
  ]) {
    assert.equal(parseAsk({ ask: [{ question: text }] })?.secret, true, "Settings only: " + text)
    const choice = parseAsk({ about: "other", ask: [{ question: "Choose", choices: ["Skip", text] }] })
    assert.deepEqual(choice?.parts[0]?.choices, SECRET_CHOICES, text)
    const raw = { ...question, parts: [{ text: "Choose", choices: [text] }] }
    store.save("quest", { ...q, questions: [raw] })
    assert.equal(ownerAnswer(q.id, question.id, "4827", "owner").ok, false)
    assert.ok(!JSON.stringify(store.get("quest", q.id)).includes('"4827"'))
  }
  for (const [text, choices] of [
    ["How long should password reset links last?", ["15 minutes", "30 minutes"]],
    ["Should a password reset link last 15 or 30 minutes?", ["15 minutes", "30 minutes"]],
    ["Should password-reset tokens expire after an hour?", ["Yes", "No"]],
    ["What is the password reset token lifetime?", ["15 minutes", "30 minutes"]],
    ["Which password policy should we use?", ["12 characters", "16 characters"]],
    ["What API-key rotation interval should we use?", ["30 days", "90 days"]],
    ["How often should we rotate API keys?", ["Monthly", "Yearly"]],
  ] as const) {
    const ask = [{ question: text, choices }]
    const parsed = parseAsk({ ask, about: "other" })
    assert.ok(parsed)
    assert.deepEqual(parsed.parts, [{ text, choices }], text)
    assert.equal(parseAsk({ ask, about: "keys" })?.secret, true)
    assert.equal(parseAsk({ ask, secret: true })?.secret, true)
    store.save("quest", { ...q, questions: [{ ...question, ...parsed }] })
    assert.equal(answerQuestion(q.id, question.id, choices[0], "god").ok, false)
    assert.equal(ownerAnswer(q.id, question.id, choices[0], "owner").ok, true, text)
    assert.equal(store.get("quest", q.id)?.questions?.[0]?.answer, choices[0])
  }
  store.save("quest", q)
  assert.equal(ownerAnswer(q.id, question.id, "Azul, por favor", "owner").ok, true)
  assert.equal(ownerAnswer(q.id, question.id, "Gold", "owner").ok, false)
  assert.equal(store.get("quest", q.id)?.questions?.[0]?.answer, "Azul, por favor")
  console.log("Owner only, immediate publication, credential choices and duplicate protection passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
