import assert from "node:assert/strict"
import type { Message, User } from "../../src/types.ts"
import { project } from "../made-up.ts"
import { confirmGodPicks, picksStore, trackGodPicks } from "../../src/web/god-picks.ts"
import { getStoredPicks, setStoredPicks, setQuestionDraft, getQuestionDraft } from "../../src/web/game/question.tsx"

const values = new Map<string, string>()
const local = new Map<string, string>()
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (key: string) => local.get(key) ?? null,
  setItem: (key: string, value: string) => local.set(key, value),
  removeItem: (key: string) => local.delete(key),
} })
Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => values.set(key, value),
  removeItem: (key: string) => values.delete(key),
} })

const owner: User = { id: "owner", name: "Owner", role: "owner", email: "", at: 1 }
const note: Message = { id: "reply-one", project: project.id, at: 2, from: "god", text: "Which layouts?",
  asks: true, multi: true, answers: ["Focus", "Compact", "Pinned"] }
const reply: Message = { id: "sent", project: project.id, at: 3, from: "you", by: owner.id,
  text: "Focus, Pinned", re: { message: note.id, from: "god", text: note.text } }
const draft = "god:" + note.id
const other = JSON.stringify(["another", draft])
const picks = { 0: ["Focus", "Pinned"] }
const durable = "ichor:qpicks:" + JSON.stringify([owner.id, project.id, "", draft])
const parallel = "ichor:qpicks:" + JSON.stringify([owner.id, "another-project", "", draft])
function confirm(sent = reply, question = note, me = owner) {
  confirmGodPicks(me, new Map([[project.id, project]]), new Map([[question.id, question], [sent.id, sent]]))
}

setStoredPicks(draft, picks)
setStoredPicks(other, picks)
setQuestionDraft(draft, "Keep this alternative")
confirm()
assert.deepEqual(getStoredPicks(draft), picks)
trackGodPicks(draft, owner.id, note, reply.id)
local.set(durable, JSON.stringify(picks))
local.set(parallel, JSON.stringify(picks))
confirm({ ...reply, id: "competing" })
confirm({ ...reply, by: "another" })
confirm(reply, note, { ...owner, id: "another" })
confirm(reply, { ...note, text: "Changed question" })
confirm({ ...reply, project: "elsewhere" })
assert.deepEqual(getStoredPicks(draft), picks)
assert.equal(local.get(durable), JSON.stringify(picks))

// Even editing back to identical labels invalidates the old submission.
setStoredPicks(draft, { 0: ["Focus"] })
setStoredPicks(draft, picks)
confirm()
assert.deepEqual(getStoredPicks(draft), picks)
trackGodPicks(draft, owner.id, note, reply.id)
picksStore.clear()
confirm()
assert.equal(values.has("ichor:qpicks:" + draft), false)
assert.equal(local.has(durable), false, "confirmed picks must not return from durable storage")
assert.equal(local.get(parallel), JSON.stringify(picks))
assert.deepEqual(getStoredPicks(draft), {})
assert.deepEqual(getStoredPicks(other), picks)
assert.equal(getQuestionDraft(draft), "Keep this alternative")
setStoredPicks(draft, picks)
confirm()
assert.deepEqual(getStoredPicks(draft), picks)
trackGodPicks(draft, owner.id, note, reply.id)
local.set(durable, JSON.stringify({ 0: ["Compact"] }))
confirm()
assert.equal(local.get(durable), JSON.stringify({ 0: ["Compact"] }), "another tab's newer picks survive")
console.log("Only the matching authenticated God reply clears submitted picks once, without a mounted card.")
