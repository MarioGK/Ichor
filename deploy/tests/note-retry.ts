import { deepStrictEqual, match, doesNotMatch } from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Message as Note, Project, User } from "../../src/types.ts"
import { Message } from "../../src/web/game/chat.tsx"
import { retryNote } from "../../src/web/game/note-retry.tsx"
import { ORDERS } from "../../src/rights.ts"
import { NOW, project } from "../made-up.ts"

const owner: User = { id: "alex", role: "owner", name: "Alex", email: "", at: NOW }
const member: User = { ...owner, id: "sam", role: "guest" }
const note: Note = {
  id: "123456789abcdef012345678", project: project.id, by: owner.id, from: "you",
  text: "Where is the draft?", at: NOW, note: "open", state: "failed", missed: 3,
}
function render(over: Partial<Note> = {}, p: Project = project, guest = false) {
  return renderToStaticMarkup(createElement(Message, {
    m: { ...note, ...over }, projects: [p], users: [owner, member], quests: [], media: [],
    meId: guest ? member.id : owner.id, guest,
  }))
}
const action = /<button\b[^>]*>[^]*?Try again/
match(render(), action)
match(render({ by: undefined, retrySeq: 1 }), action)
doesNotMatch(render({}, project, true), action)
doesNotMatch(render({}, { ...project, archived: NOW }), action)
doesNotMatch(render({}, { ...project, reading: [note.id] }), action)
for (const over of [
  { by: member.id }, { by: project.id }, { from: "god" }, { other: "elsewhere" },
  { habit: "daily" }, { todo: { id: "todo", why: "now" } }, { wake: { quest: "q", n: 1 } },
  { hops: 1 }, { back: true }, { note: "done" }, { state: undefined }, { project: "missing" },
] satisfies Partial<Note>[]) doesNotMatch(render(over), action)

deepStrictEqual(ORDERS["note.retry"], { who: "owner" })
for (const retrySeq of [undefined, 2]) {
  const answer = await retryNote({ ...note, retrySeq }, async (order, body) => {
    deepStrictEqual([order, body], ["note.retry", { project: project.id, id: note.id, retrySeq: retrySeq ?? 0 }])
    return { ok: false, why: "Already retried." }
  })
  deepStrictEqual(answer, { ok: false, why: "Already retried." })
}
console.log("Only failed open owner notes offer Try again. The order carries the original ID and retry generation.")
