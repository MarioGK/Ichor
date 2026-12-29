/** Overlay unchanged on 4a73cf02b. Inspect the prompt actually sent, excluding saved examples in history. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { phases, type PlanDraft, type PlanReply } from "../../src/plan-draft.ts"
import { project } from "../made-up.ts"

function examples(prompt: string) {
  const found: PlanReply[] = []
  for (const start of prompt.matchAll(/\{\s*"phase"\s*:/g)) {
    for (let end = prompt.indexOf("}", start.index); end >= 0; end = prompt.indexOf("}", end + 1)) {
      try {
        found.push(JSON.parse(prompt.slice(start.index, end + 1)))
        break
      } catch { /* Inner choice or question closed before the outer example. */ }
    }
  }
  return found
}

const dir = mkdtempSync("/tmp/ichor-group-prompt-")
process.env.ICHOR_HOME = dir
process.env.ICHOR_DEV = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { planningPrompt } = await import("../../src/god/brainstorm-turn.ts")
  const second = { ...project, id: "second", name: "Second" }
  const cases = []
  for (const [kind, projects, owner] of [
    ["member", [project], false], ["local", [project], true], ["Grand", [project, second], true],
  ] as const) {
    for (const [i, phase] of phases.entries()) {
      const draft: PlanDraft = {
        id: "private", by: "author", version: i + 1, updated: 1, projects: projects.map(p => p.id),
        turns: phases.slice(0, i).map((prior, n) => ({
          text: n ? "Keep choice " + n : "Design a bookshelf",
          reply: { phase: prior, text: "Compare approaches", question: "Decision " + (n + 1) + "?" },
        })),
      }
      draft.turns.push({ text: i ? "Keep choice " + i + ". Layout and order remain unresolved." : "Design a bookshelf" })
      for (const searched of [false, true]) {
        const full = planningPrompt(draft, [...projects], owner, [], "", searched ? [] : undefined)
        const rules = full.split("Selected projects and evidence:")[0]!
        const shapes = examples(rules)
        const singular = rules.match(/one focused question|ask one focused short question|reopen just the unresolved decision|reply-level "multi"|one question at a time/gi) ?? []
        const grouped = shapes.filter(s => s.questions && s.questions.length >= 2)
        cases.push({ kind, phase, searched, full, rules, shapes, singular, grouped })
      }
    }
  }
  console.log("planningPrompt cases", cases.length, "singular instructions", [...new Set(cases.flatMap(c => c.singular))],
    "missing grouped examples", cases.filter(c => !c.grouped.length).length)
  for (const { kind, phase, searched, full, rules, shapes, singular, grouped } of cases) {
    const tag = [kind, phase, searched ? "lookup complete" : "initial"].join(" ")
    assert.deepEqual(singular, [], tag)
    assert.ok(grouped.length, tag + " needs a grouped example")
    assert.ok(rules.includes("Next phase: " + phase), tag)
    assert.equal(rules.includes("already ran the public lookup"), searched, tag)
    assert.match(rules, /\b(?:all|every)\b[^.]{0,150}independent[^.]{0,180}(?:together|same|one|single)/i, tag)
    assert.doesNotMatch(rules, /(?:up to|at most|maximum of|limit to) (?:3|three) (?:independent )?questions/i, tag)
    assert.match(rules, /(?:defer|wait|until|postpone|hold|depend\w* on)[^.]{0,150}(?:answer|depend|decision)|(?:answer|depend\w*)[^.]{0,120}(?:defer|wait|later|first)/i, tag)
    assert.match(rules, /(?:honor|preserve|respect|keep)[^.]{0,90}(?:decisions|answered|settled)/i, tag)
    for (const shape of shapes) {
      assert.equal(shape.question, undefined, tag)
      if (shape.phase === "review") {
        assert.ok(shape.briefs?.length && !shape.questions, tag)
      } else {
        assert.ok(shape.questions && shape.questions.every(q => q.question && (q.choices?.length || q.suggestion)), tag)
        if (kind === "member") assert.ok(shape.questions.every(q => !q.suggestion), tag)
      }
    }
    if (phase === "review") {
      assert.ok(shapes.some(s => s.phase === "review"), tag)
      assert.ok(grouped.some(s => s.phase !== "review"), tag)
      assert.match(full, /Keep choice 4\. Layout and order remain unresolved\./)
    } else assert.ok(grouped.some(s => s.phase === phase), tag)
  }
  console.log("Local, member and Grand prompts across five phases with and without completed lookup. Prompt inspection only.")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
