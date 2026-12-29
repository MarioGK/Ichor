/** A private draft link is valid only as the sole query on an exact workspace chat. */
import assert from "node:assert/strict"
import { inner, spoken, within, words } from "../../src/address.ts"
import { parseRoute } from "../../src/web/routes.ts"

const spaces = [{ id: "iam", name: "Books", names: ["library"] }, { id: "you", name: "Music" }]
const quests = [{ id: "x", project: "iam", n: 8 }]
const id = "a0bc456789abcdef01234567"
const query = "?plan=" + id
const chat = "w/iam/chat"
const address = "/books/chat"
const read = (s: string) => within(s, spaces, quests)
const say = (s: string) => words(s, spaces, quests)
assert.equal(say(chat + query), address + query, "Ready-to-review private plan lost from chat address")
for (const s of [address, "/library/chat", "/w/iam/chat", "/#w/iam/chat"]) {
  const result = read(s + query)
  assert.deepEqual(result, { to: chat + query, found: true })
  assert.equal(spoken(s + query, spaces, quests), address + query)
  const route = parseRoute(result.to)
  assert.equal(route.name, "workspace-chat")
  assert.equal(route.id, "iam")
  assert.equal(route.raw, chat + query)
}
assert.equal(read("/music/chat" + query).to, "w/you/chat" + query)
for (const s of ["?plan=", "?plan=x", "?plan=" + id.slice(1), query + "a", "?plan=" + id.toUpperCase(),
  "?plan=%61" + id.slice(1), query + "&plan=" + id, query + "&x=1", "?x=1&plan=" + id, query + "/", query + "?"]) {
  assert.equal(say(chat + s), address)
  assert.equal(read(address + s).to, chat)
  assert.equal(read("#" + chat + s).to, chat)
}
for (const s of ["/books", "/books/chat/", "/books//chat", "/books/chat/note", "/books/board", "/books/settings", "/books/8",
  "/books-2/chat", "/w/iam/chat/", "/w/iam//chat", "/ghost/chat", "/menu", "/#w/iam/chat/note", "/#w/iam/board", "/#w/iam/quest/x"]) {
  assert(!read(s + query).to.includes("plan="), s)
}
assert.equal(read("/books-2/chat" + query).found, false)
assert.equal(read("/books-2/chat").found, true)
assert.equal(inner("/books/8?line=8&plan=" + id, spaces, quests).to, "w/iam/quest/x?line=8")
assert.equal(say("w/iam/quest/x/agent/a?turn=2"), "/books/8/agent/a?turn=2")
assert.equal(say("w/iam/setup/routines/policies?policy=sample"), "/books/settings/routines/policies?policy=sample")
console.log("Private plan URL roundtrips through chat, rename and history. Invalid, extra, duplicate, misplaced and ambiguous links rejected. Quest and policy queries survive.")
