/** Opening the chat at one message of the God does not crash, and only a question for the one who looks waits for an answer. */
import type { Message } from "../../src/types.ts"
import { buildChatStream } from "../../src/web/game/chat.tsx"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }

const plain: Message = { id: "m1", from: "god", project: "p", text: "Hi", at: 1 }
const needsAnswer = (m: Message, guest = false) => {
  const { stream } = buildChatStream({ messages: [m], quests: [], projects: [], focus: "m1", guest })
  const entry = stream.find(e => e.kind === "msg")
  need(entry?.kind === "msg", "The message is in the chat.")
  return entry.needsAnswer
}

need(needsAnswer(plain) === false, "A plain message waits for no answer.")
need(needsAnswer({ ...plain, asks: true }) === true, "A question of the God waits for the owner.")
need(needsAnswer({ ...plain, asks: true }, true) === false, "A guest owes no answer.")
console.log("The chat opens at a message of the God, and only the owner owes an answer to a question.")
