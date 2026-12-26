import { deepStrictEqual, equal } from "node:assert/strict"
import type { Message, Project, Quest } from "../../src/types.ts"
import { buildChatStream } from "../../src/web/game/chat.tsx"

const project = { id: "p", name: "Lantern", push: "ask" } as Project
const quest: Quest = {
  id: "plan", n: 1, project: project.id, title: "Light the way", goal: "Show a path",
  state: "asking", at: 10, round: 1,
}
const suggestion: Message = {
  id: "idea", project: project.id, from: "god", text: "", at: 20,
  suggest: { kind: "wish", key: "light", text: "Add a lamp", why: "It is dark", state: "open" },
}
const note: Message = { id: "note", project: "p", from: "you", text: "Old note", note: "open", at: 30 }
const old: Message = { id: "old", project: "p", from: "god", text: "Old discussion", at: 50 }
const history: Message = { ...old, id: "asking-plan", quest: quest.id, at: 60 }
const line = { id: "reset", at: 100_000_000 }
const recent = { ...old, id: "recent", at: line.at + 1 }
const messages = [suggestion, note, old, history, recent]
function rows(q = quest, msgs = messages, since = 40, show = false, allowed = true, jump?: { questId?: string; messageId?: string }) {
  return buildChatStream({
    messages: msgs, quests: [q], fresh: [line], since, projects: [project],
    freshView: { archived: !allowed, showBefore: show, jump },
  }).stream.filter(r => r.kind !== "day")
}
const keys = (list: ReturnType<typeof rows>) => list.map(r => r.key)
const collapsed = ["fresh-reset", "quest-plan", "idea", "recent"]
for (const jump of [undefined, { questId: "plan" }, { messageId: "idea" }]) {
  const stream = rows(quest, messages, 40, false, true, jump)
  deepStrictEqual(keys(stream), collapsed)
  deepStrictEqual(stream.map(r => r.at), [line.at, quest.at, suggestion.at, recent.at])
  deepStrictEqual(stream[1]?.kind === "quest" && stream[1].history, [])
}
deepStrictEqual(keys(rows(quest, messages, 40, true)), ["idea", "old", "quest-plan", "fresh-reset", "recent"])
deepStrictEqual(keys(rows(quest, messages, 0, true)), ["idea", "note", "old", "quest-plan", "fresh-reset", "recent"])
deepStrictEqual(keys(rows(quest, messages, 40, false, false)), ["fresh-reset", "recent"])
deepStrictEqual(keys(rows({ ...quest, may: [] })), ["fresh-reset", "idea", "recent"])
const guest = buildChatStream({
  messages, quests: [quest], fresh: [line], since: 40, projects: [project], guest: true,
  freshView: { archived: false, showBefore: false },
})
deepStrictEqual(keys(guest.stream.filter(r => r.kind !== "day")), ["fresh-reset", "recent"])
const answered: Quest = { ...quest, state: "working" }
const declined: Message = { ...suggestion, suggest: { ...suggestion.suggest!, state: "no" } }
deepStrictEqual(keys(rows(answered)), ["fresh-reset", "idea", "recent"])
deepStrictEqual(keys(rows(answered, [declined, ...messages.slice(1)])), ["fresh-reset", "recent"])
const newer = { ...history, id: "asking-again", at: recent.at + 1 }
const stream = rows(quest, [...messages, newer])
deepStrictEqual(keys(stream), ["fresh-reset", "idea", "recent", "quest-plan"])
const last = stream.at(-1)
deepStrictEqual(last?.kind === "quest" && last.history, [newer])
equal(last?.at, newer.at)
console.log("Fresh decisions keep their times, follow the divider once, and leave when answered.")
process.exit(0)
