import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Task } from "../../src/types.ts"
import { QuestPageView, questHasLocalPaths } from "../../src/web/game/quest.tsx"
import { byKey, leaders, NOW, project, tasks } from "../made-up.ts"

// Before work starts there is no separate ProofList to mask a wrong "No proof yet".
const q = byKey.asking!
const base = tasks.find(t => t.quest === q.id && t.n === 1)!
type Evidence = Pick<Task, "checked" | "notes"> & { checks?: { what: string; saw: string }[] }

function render(evidence: Evidence, target: string) {
  return renderToStaticMarkup(createElement(QuestPageView, {
    q, tasks: [{ ...base, ...evidence }], target, project, leaders, users: [], media: [],
    backTo: "/", backLabel: "Back", backShort: "Back", now: NOW, tell: () => true,
    changedFiles: ["src/web/app.tsx"],
  }))
}

function check(name: string, evidence: Evidence, expected: string[]) {
  const detail = render(evidence, `task/${base.id}`)
  const proof = render(evidence, "proof")
  const hasText = expected.length > 0
  const hasRow = hasText || !!evidence.checks?.length
  assert.ok(detail.includes(`data-task-detail="${base.id}"`), name)
  assert.equal(/Helper(?:&#x27;|')s note/.test(detail), hasText, `${name} heading`)
  assert.equal(proof.includes('class="task-checked"'), hasText, `${name} text block`)
  assert.equal(proof.includes("Commands and checks"), hasRow, `${name} section`)
  assert.equal(proof.includes('class="qp-proof-check"'), hasRow, `${name} row`)
  assert.equal(proof.includes("Task commands and checks"), hasRow, `${name} task evidence disclosure`)
  assert.equal(proof.includes("Checks and evidence appear here as the quest runs."), !hasRow, `${name} empty state`)
  for (const html of [detail, proof]) {
    let last = -1
    for (const text of expected) {
      const index = html.indexOf(text)
      assert.ok(index > last, `${name} missing or out of order: ${text}`)
      assert.equal(html.lastIndexOf(text), index, `${name} repeated: ${text}`)
      last = index
    }
  }
  return { detail, proof }
}

const reason = "style.css: colour changed, has nothing to do with the task"
check("historical notes only", { notes: [reason] }, [reason])
check("checked only", { checked: "Reviewed the toggle" }, ["Reviewed the toggle"])
check("combined", {
  checked: "Reviewed the toggle\nSaved observation",
  notes: [" Saved observation ", "  ", reason, "Next observation", `\n${reason}  `],
}, ["Reviewed the toggle", "Saved observation", reason, "Next observation"])
check("duplicate", { checked: " Same evidence ", notes: ["Same evidence", "Same evidence "] }, ["Same evidence"])
check("blank", { checked: " \n ", notes: ["", "\t"] }, [])
check("empty", {}, [])

const commands = check("command only", { checks: [{ what: "Inspect the timer", saw: "Timer rang" }] }, [])
assert.ok(commands.proof.includes("Inspect the timer") && commands.proof.includes("Timer rang"))

const linked = { notes: ["Inspect [timer source](file:///home/dev/.t3/worktrees/abcdef12/wt/src/web/app.tsx#L12)", "bun verify-timer\n  first\n    second"] }
assert.equal(questHasLocalPaths(q, [base]), false)
assert.equal(questHasLocalPaths(q, [{ ...base, ...linked }]), true)
const formatted = check("formatted notes", linked, ["timer source", "bun verify-timer"])
for (const html of [formatted.detail, formatted.proof]) {
  assert.ok(html.includes(`href="#w/${project.id}/quest/${q.id}/changes/quest/src%2Fweb%2Fapp.tsx?line=12"`))
  assert.ok(html.includes('<pre class="jf-cmd-out">first\n    second</pre>'))
}
console.log("Task details and quest Proof show distinct saved evidence, links and command output.")
