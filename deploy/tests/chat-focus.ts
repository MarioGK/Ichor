/** The chat opened at one message, as every notification and every hit of the search does. A name that was not there left the whole page blank. */
import { buildChatStream } from "../../src/web/game/chat.tsx"
import type { Message, Project } from "../../src/types.ts"

const now = Date.now()
const project = { id: "p", name: "Harbor", url: "u", branch: "main", rule: "any", servers: [], push: "ask", models: {} } as unknown as Project
const said = (id: string, more: Partial<Message> = {}) => ({ id, project: "p", from: "god", text: `Words of ${id}`, at: now - 9_000, ...more }) as Message
const messages = [
  said("plain"),
  said("answered", { asks: true, at: now - 8_000 }),
  said("mika", { asks: true, to: "mem", at: now - 7_000 }),
  { id: "answer", project: "p", from: "you", by: "owner", text: "Yes", at: now - 1_000 } as Message,
  said("asked", { asks: true, at: now - 500 }),
]
const golden = (focus: string, who: object) => {
  const row = buildChatStream({ messages, quests: [], projects: [project], now, focus, ...who }).stream.find(e => e.kind === "msg" && e.message.id === focus)
  if (row?.kind !== "msg") throw new Error(`The message ${focus} is not in the chat.`)
  return row.needsAnswer
}
const owner = { meId: "owner", mine: new Set(["owner"]) }, member = { meId: "mem", mine: undefined }
for (const [focus, who, is, what] of [
  ["plain", owner, false, "an ordinary message for the owner"], ["asked", owner, true, "an open question to the owner"],
  ["answered", owner, false, "a question opened again after the answer"],
  ["asked", member, false, "a question to the owner, seen by a member"], ["mika", member, true, "a question to the member"],
] as const) if (golden(focus, who) !== is) throw new Error(`Opened at ${what}: it should ${is ? "" : "not "}wait for an answer.`)
/** Without a word about who looks it is the owner, and a guest owes no answer. */
for (const [focus, guest, is] of [["plain", false, false], ["asked", false, true], ["asked", true, false]] as const)
  if (golden(focus, { guest }) !== is) throw new Error(`Opened at ${focus} by ${guest ? "a guest" : "the owner"}: it should ${is ? "" : "not "}wait for an answer.`)
console.log("The chat opens at one message.")
process.exit(0)
