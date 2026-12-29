/** Q140, approved December 27. Ichor picks a list, gallery or comparison for ordinary choices. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { PlanDraft } from "../../src/plan-draft.ts"

const home = mkdtempSync("/tmp/ichor-adaptive-protocol-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { parseAsk, parsePendingRequests, SECRET_CHOICES } = await import("../../src/ask.ts")
  const { normalizeOptions, questionLayout } = await import("../../src/question-options.ts")
  const { quickAnswers } = await import("../../src/quick-answer.ts")
  const { readPlanReply, planningPrompt } = await import("../../src/god/brainstorm-turn.ts")
  const { ASK_RULE, ASK_TOOL, GOD_RULES } = await import("../../src/prompts.ts")
  const { BALANCED } = await import("../../src/model-sets.ts")
  const project = { id: "lake", name: "Lake", branch: "main", url: "", rule: "any", push: "ask", servers: [], models: BALANCED } as const
  const draft: PlanDraft = { id: "draft", projects: ["lake"], by: "reader", updated: 1, version: 1,
    turns: [{ text: "Give me nine colors to choose from." }] }
  const prompt = (d: PlanDraft) => planningPrompt(d, [{ ...project, servers: [] }], true, [], "")
  const planner = prompt(draft)
  for (const text of [GOD_RULES, ASK_RULE, ASK_TOOL, planner]) {
    for (const [i, word] of ["three", "four", "five", "six", "seven", "eight", "nine"].entries())
      assert.ok(text.includes(`${i + 3} ${word}`))
    for (const term of ["standalone plain labels", "Markdown", "safe HTML", "multi", "preview", "#RRGGBB", "sample", "nine Inbox layouts", "pros", "cons"])
      assert.ok(text.includes(term), term)
    assert.doesNotMatch(text, /0-2 standalone|2–5 concise/)
  }
  for (const text of [ASK_RULE, ASK_TOOL, GOD_RULES]) {
    assert.match(text, /only when blocked by missing human information/)
    assert.match(text, /"options":\[\{"label":/)
    assert.match(text, /Never invent missing facts or recommend approvals/)
  }
  const question = "Which **colors**?"
  const options = Array.from({ length: 12 }, (_, i) => ({
    label: `Shade ${i + 1}`, detail: "<b>Muted</b>", preview: `#ABC1${10 + i}`, pros: "Soft contrast", cons: "Less vivid",
  }))
  const ideas = { phase: "ideas", text: "Compare tones.", question, multi: true }
  const read = (raw: unknown, d = draft) => readPlanReply(d, JSON.stringify(raw))
  for (const n of [2, 3, 4, 5, 6, 7, 8, 9, 12]) {
    const rich = options.slice(0, n)
    const choices = rich.map(o => o.label)
    assert.deepEqual(quickAnswers(choices), choices)
    const part = { question, choices, multi: true, recommended: choices[0], options: rich.toReversed() }
    const parsed = parseAsk({ about: "other", ask: [part] })
    assert.deepEqual(parsed?.parts, [{ text: question, choices, multi: true, recommended: choices[0], options: rich }])
    const reply = read({ ...ideas, choices: rich })
    if (n > 9) assert.equal(reply, undefined)
    else {
      assert.deepEqual(reply?.choices, rich)
      assert.equal(reply?.multi, true)
    }
    console.log(n, "God", quickAnswers(choices).length, "quest", parsed?.parts[0]?.choices.length, "planner", reply?.choices?.length ?? "outside range")
  }

  // “Show me nine Inbox layouts with a small formatted example of each.”
  const layouts = [
    ["Focus", "**Next decision**<br>Choose a title"],
    ["Compact", "**Lake** · Title · Today"],
    ["Split", "**Lake** | Choose a title<br>Forest | Pick a font"],
    ["By project", "**Lake**<br>Title · Font<br>**Forest**<br>Accent"],
    ["Cards", "<strong>Choose a title</strong><br><em>Lake · Today</em>"],
    ["Priority", "**High** · Title<br>Normal · Font"],
    ["Timeline", "**Morning** · Font<br>**Evening** · Title"],
    ["Columns", "**Today | Later**<br>Title | Font"],
    ["Pinned", "**Pinned** · Title<br>Other · Font"],
  ] as const
  const samples = layouts.map(([label, sample]) => ({ label, sample }))
  const labels = samples.map(o => o.label)
  const inbox = { question: "Which Inbox layout?", choices: labels, options: samples }
  const gallery = parseAsk({ about: "other", ask: [inbox] })?.parts[0]
  assert.deepEqual(gallery?.choices, labels)
  assert.deepEqual(gallery?.options, samples)
  assert.equal(questionLayout(gallery!.options!), "gallery")
  assert.deepEqual(parsePendingRequests([{ about: "other", questions: [inbox] }])?.parts[0], gallery)
  assert.equal(parseAsk({ about: "live", ask: [inbox] })?.parts[0]?.options, undefined)
  const proposed = samples.map(o => ({ ...o, detail: "Example with two topics" }))
  const plan = read({ ...ideas, question: inbox.question, choices: proposed })
  assert.deepEqual(plan?.choices, proposed)
  assert.equal(questionLayout(plan!.choices!), "gallery")
  const resumed = prompt({ ...draft, turns: [{ text: "Show nine layouts", reply: plan }, { text: "Focus" }] })
  for (const { sample } of samples) assert.ok(resumed.includes(sample), sample)
  console.log("Inbox gallery", labels.join(", "))
  assert.equal(questionLayout(normalizeOptions(samples.slice(1), labels)), "list")
  assert.equal(questionLayout(normalizeOptions(labels.map(label => ({
    label, sample: '<img src="https://example.invalid/pixel"><button>Open</button>',
  })), labels)), "list")

  const [a, b] = [options[0]!, options[1]!]
  const part = { question, choices: [a.label, b.label], options: [a, b] }
  const written = { question: "Which title?", choices: [], suggestion: { text: "Morning colors" } }
  const provider = { about: "other", questionCount: 2, input: { questions: [
    { question, options: [a, b], multiSelect: true }, written,
  ] } }
  const recovered = parsePendingRequests([provider], 2)
  assert.deepEqual(recovered?.parts[0], { text: question, choices: part.choices, options: part.options, multi: true })
  assert.deepEqual(recovered?.parts[1]?.suggestion, written.suggestion)
  assert.equal(parsePendingRequests([provider], 3), undefined)
  assert.equal(parsePendingRequests([{ ...provider, questionCount: 3 }]), undefined)
  assert.equal(parsePendingRequests([provider, { kind: "approval" }]), undefined)
  assert.equal(parsePendingRequests([{ question, options: [a, null] }]), undefined)
  assert.equal(parsePendingRequests([provider, { question, sensitive: true }])?.parts[0]?.options, undefined)
  for (const about of [undefined, null, false, "unknown", "delete", "money", "live", "keys"]) {
    const result = parseAsk({ about, ask: [part] })?.parts[0]
    assert.ok(result)
    assert.equal(result.options, undefined)
    assert.deepEqual(result.choices, about === "keys" ? SECRET_CHOICES : part.choices)
  }
  for (const flag of [{ approval: true }, { requiresPermission: true }, { kind: "unread" }, { question: "Approve deployment?" }])
    assert.equal(parseAsk({ about: "other", ask: [{ ...part, ...flag }] })?.parts[0]?.options, undefined)
  const duplicate = parseAsk({ about: "other", ask: [{ ...part, options: [a, a, b] }] })
  assert.deepEqual(duplicate?.parts[0]?.options, [{ label: a.label }, b])
  for (const bad of [null, false, {}, "true", "https://example.invalid"]) {
    const plain = parseAsk({ about: "other", ask: [{ ...part, options: bad, multi: bad }] })
    assert.deepEqual(plain?.parts, [{ text: question, choices: part.choices }])
    const reply = read({ ...ideas, multi: bad, choices: [{ ...a, preview: bad, sample: false, pros: null, cons: false }, b] })
    assert.deepEqual(reply?.choices?.[0], { label: a.label, detail: a.detail })
    assert.equal(reply?.multi, undefined)
  }
  const valid = { ...ideas, choices: [{ ...a, recommended: true }, b] }
  for (const choices of [[a], [a, { ...a, label: a.label.toLowerCase() }], [a, { ...b, detail: null }],
    valid.choices.map(c => ({ ...c, recommended: true }))]) assert.equal(read({ ...ideas, choices }), undefined)
  const research = { ...valid, phase: "research", tradeoff: "Softer tones reduce contrast." }
  assert.equal(read(research), undefined)
  assert.equal(read({ ...valid, tradeoff: research.tradeoff }), undefined)
  const next = { ...draft, turns: [{ text: draft.turns[0]!.text, reply: read(valid) }, { text: "Shade 1, Shade 2" }] }
  assert.equal(read(research, next)?.tradeoff, research.tradeoff)
  const history = prompt(next)
  for (const term of ["focused short questions", '"questions":[{"question":"first independent question"', "principal benefit and cost", a.preview, "Shade 1, Shade 2", '"multi":true', '"recommended":true'])
    assert.ok(history.includes(term), term)
  assert.ok(!history.includes("Ask one focused short question"))
  const review = { phase: "review", text: "Ready", proof: "Compare samples", briefs: [
    { project: "lake", title: "Compare", goal: "Study tones", proof: "Samples", reviewOnly: true, after: [] },
  ] }
  assert.equal(read(review, next), undefined)
  const ready: PlanDraft = { ...draft, turns: [{ text: "Samples", reply: { ...read(valid)!, phase: "proof" } }] }
  assert.deepEqual(read(review, ready)?.briefs, review.briefs)
  assert.equal(read({ ...review, multi: true }, ready), undefined)
  assert.equal(read({ ...review, choices: [a, b] }, ready), undefined)
  console.log("Prompt formats, provider recovery, sensitive decisions and private phase boundaries passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
