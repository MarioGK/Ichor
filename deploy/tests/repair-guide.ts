import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "..", "..")
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8")
const recovery = read("docs/product/recovery.md")
const questions = read("docs/questions.md")
const guides = {
  "recovery.md": { body: recovery, prefix: "../../" },
  "questions.md": { body: questions, prefix: "../" },
}

const links = [
  ["repair policy", "src/repair-policy.ts"],
  ["repair ledger", "src/repair-ledger.ts"],
  ["repair questions", "src/engine/repair-questions.ts"],
  ["repair delivery", "src/engine/repair-delivery.ts"],
  ["stuck repair", "src/stuck/repair.ts"],
  ["repair policy fixture", "deploy/tests/repair-policy.ts"],
  ["repair delivery fixture", "deploy/tests/repair-delivery.ts"],
  ["stuck repair fixture", "deploy/tests/repair-stuck.ts"],
  ["guide regression", "deploy/tests/repair-guide.ts"],
] as const

for (const [page, { body, prefix }] of Object.entries(guides)) {
  for (const [name, target] of links) {
    const href = prefix + target
    assert.ok(body.includes(`](${href})`), `${page} must link ${name}: ${href}`)
    assert.ok(existsSync(resolve(root, target)), `${page} links a missing ${name}: ${target}`)
  }
}

const policy: [string, RegExp][] = [
  ["explicit routine-only delegation", /owner explicitly delegates only routine, clear technical recovery decisions/i],
  ["system repair is not an owner answer", /system repair[\s\S]{0,200}not an owner answer/i],
  ["no fabricated owner answer", /never fabricates an owner answer/i],
  ["reviews existing outstanding and stalled cases", /reviews existing outstanding technical questions and stalled quests as well as new incidents/i],
  ["prior scoped answers constrain but never authorize", /prior scoped answers can constrain this step but never authorize a new action or approval/i],
  ["root-cause investigation before retry", /investigat\w* the root cause[\s\S]{0,120}before retrying/i],
  ["no bypass of dependencies, approvals or independent proof", /never bypasses dependencies, mandatory approvals or independent proof/i],
  ["shared three-attempt budget per incident", /one shared budget of at most three automatic attempts per incident/i],
  ["attempt budget persisted across restarts", /attempts per incident, persisted across restarts/i],
  ["duplicate attempt and send safety", /(?:cannot create a second attempt or duplicate send|do not add attempts or duplicate sends)/i],
  ["one evidence-backed escalation", /one evidence-backed escalation/i],
  ["evidence and stable escalation identity", /stored cause, evidence and attempt history[\s\S]{0,80}(?:stable|same) message ID/i],
  ["manual recovery", /manual recovery/i],
  ["active replies", /active replies/i],
  ["first valid answer wins", /first valid (?:owner )?answer (?:always )?wins/i],
  ["preserved model rules with mandatory Flash Angel", /model rules \(including Flash mandatory for Angel reviews\)/i],
  ["preserved dependencies", /\bdependencies\b/i],
  ["mandatory human decisions", /spending, deletion, credentials, access, releases or material scope changes/i],
  ["protected approvals and secrets", /never answers approvals, secret requests/i],
  ["private storage", /private storage/i],
  ["no public schema entry", /no public schema entry/i],
  ["private member views", /member views/i],
]

for (const [page, { body }] of Object.entries(guides)) {
  for (const [topic, re] of policy) assert.ok(re.test(body), `${page} must explain ${topic}`)
  assert.doesNotMatch(body, /every question goes directly to the owner/i, `${page} must not keep the obsolete blanket publication claim`)
}

assert.ok(questions.includes("## Bounded automatic repeat answers"), "questions.md must keep the exact bounded repeat")
assert.ok(questions.includes("report-layout-v1"), "questions.md must keep the report-layout-v1 decision")
assert.ok(questions.includes('`["List", "Table"]`'), "questions.md must keep the exact repeat choices")
console.log("Both guides document routine-only delegation, human safeguards and the three-attempt limit with live links.")
