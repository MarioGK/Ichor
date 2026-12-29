/** Resume the exact private draft even if it changed since the directory's last read. */
import assert from "node:assert/strict"
import type { User } from "../../src/types.ts"
import type { PlanDraft, PlanReply } from "../../src/plan-draft.ts"
import { canResumePlan } from "../../src/web/game/brainstorm-resume.tsx"
import { planRecommendation } from "../../src/web/game/brainstorm-chat.tsx"

const reader: User = { id: "me", role: "owner", email: "me@example.org", name: "Me", at: 1 }
const draft: PlanDraft = {
  id: "123456789012345678901234", by: reader.id, projects: ["books"], version: 4, updated: 2,
  turns: [{ text: "List my books" }],
}
const choice = { label: "Three books", detail: "Fit them on a phone.", recommended: true }
const question: PlanReply = { phase: "ideas", text: "Show a short list.", question: "How many books?", choices: [choice] }
const review: PlanReply = {
  phase: "review", text: "Build the list.", proof: "See three titles.",
  briefs: [{ project: "books", title: "Books", goal: "Read it.", proof: "See three titles.", after: [] }],
}
const reply = (value: PlanReply) => ({ turns: [{ text: "My books", reply: value }] })
const open = (patch: Partial<PlanDraft> = {}, role: User["role"] = "owner", projects = ["books", "music"]) =>
  canResumePlan({ ...draft, ...patch }, { ...reader, role }, "books", draft.id, projects)

for (const state of [
  {}, { busy: true }, { error: "Retry" }, reply(question), reply({ phase: "doubts", text: "One more idea." }),
  reply(review), { ...reply(review), starting: true }, { ...reply(review), starting: true, error: "Retry Start" },
]) {
  assert.ok(open(state))
  assert.ok(open(state, "member"))
}
assert.ok(open({ projects: ["music", "books"] }))
for (const invalid of [
  { id: "another" }, { by: "another" }, { projects: [] }, { projects: ["music"] },
  { projects: ["books", "archived"] }, { projects: ["books", "books"] }, { turns: [] }, { quests: ["launched"] },
]) assert.equal(open(invalid), false)
assert.equal(open({}, "guest"), false)
assert.equal(open({}, "member", []), false)
assert.equal(open({ projects: ["books", "music"] }, "member"), false)
assert.equal(canResumePlan(draft, reader, "books", "", draft.projects), false)
console.log("Exact signed-in draft opens during busy, retry, review, starting and no-question states. Wrong ID, reader, scope, missing membership, guest, empty and launched rejected.")

assert.deepEqual(planRecommendation(question), { text: "Three books" })
for (const patch of [
  { question: "Approve spending?" }, { tradeoff: "This would grant access." }, { text: "This deletes existing files." },
  { choices: [{ ...choice, detail: "Deploy now" }] }, { choices: [{ ...choice, recommended: false }] },
  { choices: [choice, { ...choice, recommended: false }] }, { choices: [choice, { ...choice, label: "Five" }] },
  { choices: [{ ...choice, requiresApproval: true }] }, { choices: [{ ...choice, label: "name@example.org" }] },
  { phase: "review" as const }, { secret: true },
]) assert.equal(planRecommendation({ ...question, ...patch }), undefined)
console.log("A single ordinary marked choice is editable. Ambiguous, unmarked, private, protected and review suggestions withheld.")

const written: PlanReply = {
  phase: "ideas", text: "A short title helps readers.", question: "Which title fits?",
  suggestion: { text: "Reading now", why: "It names the current shelf." },
}
assert.deepEqual(planRecommendation(written), written.suggestion)
for (const patch of [
  { question: "Approve spending?" }, { text: "Send a password." }, { multi: true }, { secret: true },
  { choices: [choice] }, { multi: false }, { sources: [{ title: "Memo", finding: "A neutral note.", secret: true }] },
  { phase: "review" as const }, { proof: "Open a quest." }, { suggestion: { text: "Someone@example.org" } },
  { suggestion: { text: "Reading now", why: "It costs money." } }, { suggestion: { text: "<a>Use me</a>" } },
  { suggestion: { text: "/home/reader/notes" } }, { sources: [{ title: "Memo", finding: "Grant full access." }] },
]) assert.equal(planRecommendation({ ...written, ...patch }), undefined)
assert.equal(planRecommendation(written, [{ text: "Write to me@example.org." }, { text: "Name the shelf." }]), undefined)
assert.equal(planRecommendation(written, [{ text: "Name the shelf." }, { text: "Send the password." }]), undefined)
console.log("Written recommendations use the same protections on restored turns.")
