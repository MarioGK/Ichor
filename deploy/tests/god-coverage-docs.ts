import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "../..")
const read = (path: string) => readFileSync(resolve(root, path), "utf8")
function section(page: string, heading: string) {
  const body = read(`docs/product/${page}.md`).split(/^#{2,3} /m).find(s => s.startsWith(heading + "\n"))
  assert.ok(body, `${page} needs a section for ${heading}`)
  return body
}

function check(body: string, topics: RegExp[], links: string[] = []) {
  for (const topic of topics) assert.match(body, topic)
  for (const path of links) {
    assert.ok(body.includes(`](../../${path})`), `Missing link to ${path}`)
    assert.ok(read(path).trim(), `Missing implementation or proof in ${path}`)
  }
}

const chat = section("conversation", "Track several outcomes from one message")
check(chat, [
  /every workspace.*Send.*complete accepted request.*dictation and supplied documents/i,
  /no extra confirmation.*protected approvals/i,
  /distinct requested outcome.*one quest.*parallel builders.*ticket IDs.*approval boundaries.*separate quests.*optional/i,
  /Each linked outcome.*quest number and status.*proof for each result/i,
  /created.*unique.*ready.*waiting.*reused.*duplicate or replay/i,
  /unresolved item and reason.*Try again.*three attempts/i,
], [
  "src/god/prompt.ts", "src/god/start.ts", "deploy/tests/god-complete-source.ts",
  "src/god/apply-quests.ts", "deploy/tests/god-outcome-persistence.ts",
  "src/god/apply.ts", "deploy/tests/god-coverage-recovery.ts",
])
assert.doesNotMatch(read("docs/product/conversation.md"), /limits inferred campaign parts to five|ignores repeated classifications of the same note/i)

check(section("planning", "Start with a wish"), [
  /12 active projects/, /private.*ordinary .*Send.*campaigns.*No planning reply/i,
])
check(section("planning", "Start or return later"), [
  /only the draft author.*Start.*revision you reviewed/i, /up to 12 quests.*Ordinary Send.*more than 12/i,
  /Retry Start.*same quest IDs/i,
])

check(section("quests", "Campaigns from chat"), [
  /more than five.*author and time.*no dependency/i, /ready.*parallel.*capacity.*model rules/i,
  /prerequisite.*shared file.*approval.*waiting/i,
  /sharing a release or check.*parallel builders.*own evidence/i, /36 scripted benchmark runs/,
], ["src/god/outcome-grouping.ts", "deploy/tests/god-outcome-grouping.ts", "deploy/trials/god-shared-delivery.ts", "src/god/outcome-coverage.ts", "src/engine/coverage-readiness.ts", "deploy/trials/god-outcome-coverage.ts"])
assert.match(read("docs/cut-a-wish.md"), /36 scripted engine runs.*completed runs.*27\.5 seconds.*91\.5 seconds.*10 versus 19 calls/)
assert.match(section("quests", "How the plan changes"), /Leader splitting.*five-quest split limit.*original inventory/i)

check(section("quests", "Verify ordinary Send after release"), [
  /synthetic.*authorized.*isolated disposable.*No private backlog.*Bryta.*paid resources.*destructive actions/i,
  /ordinary outcome coverage.*before and after/i, /bun deploy\/ichor.ts live COMMIT.*deployed SHA.*health/i,
  /8,423 characters.*17 numbered tickets.*8,000/, /19 distinct quests.*six campaigns.*6 and 7.*zero unresolved/i,
  /created, reused, ready and waiting.*unresolved item and reason/i, /overlapping builder.*prerequisite/i,
  /independent Flash Angel.*raw engine evidence.*live chat.*persisted records.*scheduling evidence/i,
  /overflow.*recovery.*replay.*isolation.*financial and destructive.*unproven/i,
], ["deploy/fixtures/god-outcomes.ts", "deploy/tests/god-coverage-docs.ts"])
console.log("Ordinary Send, private Start, scheduling and deployed coverage checks are documented")
