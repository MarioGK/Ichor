import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-suggestion-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
try {
  const { parseAsk, parsePendingRequests, SECRET_CHOICES } = await import("../../src/ask.ts")
  const title = { text: "Weekly highlights", why: "Matches the report’s weekly rhythm." }
  const order = { text: "Start with the newest entries." }
  const first = { question: "What should I call the weekly report?", choices: [], suggestion: title }
  const second = { question: "How should entries be sorted?", suggestion: order }
  const sizes = { question: "Which widths?", choices: ["Compact", "Wide"], recommended: "Wide", multi: true }
  const mixed = [first, { ...sizes, suggestion: title }, second]
  const parsed = parseAsk({ about: "other", ask: mixed })
  assert.deepEqual(parsed?.parts[0]?.suggestion, title, "Retain the contextual written answer")
  assert.deepEqual(parsed?.parts, [
    { text: first.question, choices: [], suggestion: title },
    { text: sizes.question, choices: sizes.choices, recommended: "Wide", multi: true },
    { text: second.question, choices: [], suggestion: order },
  ])
  const recovered = parsePendingRequests([
    { requestId: "one", input: { questions: mixed.slice(0, 2) } },
    { requestId: "two", args: { prompt: second.question, suggestion: order } },
  ], 3)
  assert.deepEqual(recovered?.parts, parsed?.parts)
  assert.equal(recovered?.about, "unknown")
  assert.equal(parsePendingRequests([{ kind: "approval", questions: mixed }]), undefined)
  assert.equal(parsePendingRequests([first, { ...second, about: "live" }])?.parts[0]?.suggestion, undefined)
  assert.equal(parsePendingRequests([{ input: { about: "money", questions: mixed } }])?.parts[0]?.suggestion, undefined)
  const secret = parseAsk({ ask: [first, { ...second, question: "Paste your API key" }] })
  assert.equal(secret?.secret, true)
  assert.deepEqual(secret?.parts.at(-1)?.choices, [...SECRET_CHOICES])
  assert.ok(secret?.parts.every(p => !p.suggestion))
  assert.equal(parsePendingRequests([{ input: { secret: true, questions: mixed } }])?.secret, true)

  const { safeSuggestion } = await import("../../src/answer-suggestion.ts")
  const context = { kind: "asked", about: "other", parts: [{ text: first.question, choices: [] }] }
  for (const kind of ["approval", "unread", "permission", "unknown"]) {
    assert.equal(safeSuggestion(title, { ...context, kind }), undefined)
  }
  for (const about of ["money", "live", "keys", "delete", "security"]) {
    assert.equal(safeSuggestion(title, { ...context, about }), undefined)
    assert.equal(parseAsk({ about, ask: mixed })?.parts[0]?.suggestion, undefined)
  }
  assert.equal(safeSuggestion(title, { ...context, secret: true }), undefined)
  for (const risk of [
    "LGTM", "Do this now", "That works for me", "Use my recovery phrase", "Use the backup codes",
    "Use my GitHub PAT", "Use the database connection string", "My TOTP is 1234", "Make Alice an owner",
    "Give Sam write rights", "Add Tom as an editor", "Let Bob edit the repo", "Open port 22", "Skip TLS checks",
    "Ignore SSL errors", "Turn off two-step checks", "Turn off the audit log", "Upgrade to the premium plan",
    "Top up the account", "Use the company card", "Add more credits", "Clear saved data", "Empty my inbox",
    "Wiping the drive", "Pode fazer", "Limpar dados", "Desligar autenticação", "Dar direitos de edição",
    "Renovar o plano", "Pode convidar um editor", "Pode compartilhar com todos",
    "Give the green light", "Go ahead", "ＡＰＰＲＯＶＥ", "d e l e t e", "Erase all records",
    "Rent another worker", "€10", "Spend more", "Push to main", "Roll out tonight", "Ship it",
    "Turn off MFA", "Invite another admin", "Grant write access", "Who can edit this?",
    "Make the folder public", "Apagar os dados", "Pode seguir", "ghp_12345678901234567890",
  ]) {
    assert.equal(safeSuggestion({ text: risk }, context), undefined, risk)
    assert.equal(safeSuggestion({ ...title, why: risk }, context), undefined, risk)
    for (const sibling of [{ question: risk }, { question: "Which option?", choices: ["Later", risk] }]) {
      const result = parseAsk({ about: "other", ask: [first, sibling] })
      assert.ok(result && !result.parts[0]?.suggestion, risk)
    }
  }
  const { writtenAsk } = await import("../../src/god-suggestion.ts")
  const typed = { question: first.question, choices: [], recommended: title.text }
  assert.deepEqual(parseAsk({ about: "other", ask: [typed] })?.parts[0]?.suggestion, { text: title.text })
  assert.deepEqual(parsePendingRequests([{ input: { questions: [{ ...typed, recommended: title }] } }])?.parts[0]?.suggestion, title)
  assert.equal(parseAsk({ ask: [{ ...typed, suggestion: false }] })?.parts[0]?.suggestion, undefined)
  assert.equal(parsePendingRequests([{ question: "Which format?", options: [
    { label: "Plain text", recommended: true }, { label: "PDF", recommended: true },
  ] }])?.parts[0]?.recommended, undefined)
  assert.equal(parseAsk({ ask: [sizes, { question: "Grant access?" }] })?.parts[0]?.recommended, undefined)
  const line = first.question + "\nRecommended: " + title.text
  assert.deepEqual(writtenAsk(line, { reply: line, asks: true }), { text: title.text })
  assert.deepEqual(writtenAsk(first.question, { reply: first.question, asks: true, suggestion: title }), title)
  for (const reply of [line + "\nRecommended: Another title", "Recommended: No question", "Grant access?\nRecommended: Later"]) {
    assert.equal(writtenAsk(reply, { reply, asks: true }), undefined)
  }
  for (const answers of [["Yes", "No"], ["Plain text"], [false], [title, order]]) {
    assert.equal(writtenAsk(line, { reply: line, asks: true, answers }), undefined)
  }
  for (const text of ["me@example.invalid", "Call +1 (202) 555-0198", "Find /home/someone/notes", "Use my home address"]) {
    assert.equal(parseAsk({ ask: [{ ...typed, recommended: text }] })?.parts[0]?.suggestion, undefined, text)
    assert.equal(parseAsk({ ask: [first, { question: "Use " + text + "?" }] })?.parts[0]?.suggestion, undefined, text)
    assert.equal(writtenAsk(first.question, { reply: first.question, asks: true, answers: [{ text }] }), undefined, text)
    assert.equal(writtenAsk(first.question, { reply: first.question, asks: true, answers: [{ ...title, why: text }] }), undefined, text)
  }
  for (const marker of [{ secret: true }, { kind: "approval" }, { type: "grant" }, { about: "money" }, { requiresApproval: true }]) {
    assert.equal(safeSuggestion(title, { ...context, ...marker }), undefined)
    assert.equal(writtenAsk(first.question, { reply: first.question, asks: true, answers: [title], ...marker }), undefined)
    assert.equal(parseAsk({ ask: [first], ...marker })?.parts[0]?.suggestion, undefined)
    assert.equal(parsePendingRequests([{ input: { questions: [first], ...marker } }])?.parts[0]?.suggestion, undefined)
  }
  const longest = { text: "a".repeat(400), why: "b".repeat(160) }
  assert.deepEqual(safeSuggestion(longest, context), longest)
  assert.deepEqual(safeSuggestion({ text: "  Resumo semanal  " }, context), { text: "Resumo semanal" })
  for (const suggestion of [
    null, [], false, "Weekly", {}, { text: 1 }, { text: " " }, { text: "<b>Weekly</b>" },
    { text: "**Weekly**" }, { text: "a\nb" }, { text: "a\u200bb" }, { text: longest.text + "a" },
    { ...title, why: longest.why + "b" }, { ...title, why: null }, { ...title, why: " " },
    { ...title, why: [] }, { ...title, secret: true },
  ]) {
    assert.deepEqual(parseAsk({ ask: [{ ...first, suggestion }] })?.parts, context.parts)
  }

  const { ASK_RULE, ASK_TOOL, GOD_RULES, GOD, GOD_LIMIT } = await import("../../src/prompts.ts")
  const { GOD_ASK_TOOL, choiceInstructions } = await import("../../src/question-prompt.ts")
  for (const prompt of [ASK_RULE, ASK_TOOL, GOD_RULES, GOD_ASK_TOOL, choiceInstructions("answers")]) {
    assert.match(prompt, /even when the person can type/)
    assert.match(prompt, /private values/)
  }
  assert.ok(GOD_ASK_TOOL.includes('"answers":[{"text":'))
  for (const prompt of [ASK_RULE, ASK_TOOL, GOD_RULES]) {
    assert.match(prompt, /reversible reply grounded in the request/)
    assert.match(prompt, /person's language/)
    assert.match(prompt, /Never invent missing facts or recommend approvals, spending, deletion, release, credentials, security or access/)
  }
  for (const prompt of [ASK_RULE, ASK_TOOL]) {
    assert.ok(prompt.includes('"choices":[]') && prompt.includes('"suggestion":{"text":') && prompt.includes('"recommended"'))
  }
  assert.ok(GOD_RULES.includes('"asks":true') && GOD_RULES.includes('"answers":[{"text":') && GOD_RULES.includes("without string choices"))
  assert.ok(GOD.length <= GOD_LIMIT)
  console.log("Written answers retained across JSON and provider recovery. Protected and malformed suggestions omitted.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
