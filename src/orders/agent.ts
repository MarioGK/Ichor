/** Orders of the page: agent. */
import * as v from "valibot"
import type { Orders } from "../orders.ts"
import * as agents from "../agents.ts"
import { sayToAgent } from "../agent-say.ts"
import { parse, vText, match, id, opt, SERVER, quest } from "../asked.ts"

const vAgentWords = v.pipe(vText(20_000), v.trim(), v.minLength(1, "Say something."))

export const orders = {
  async "agent.say"(x) {
    const q = quest(x.quest)
    const thread = match(x.thread, /^[\w.:-]{1,120}$/, "That is no agent.")
    const words = parse(vAgentWords, x.text)
    const mid = opt(x.id, id)
    await sayToAgent(q, thread, words, mid)
    return mid ? { got: mid } : undefined
  },
  "agent.code"(x) {
    const name = match(x.server, SERVER, "A server needs a short name: small letters, digits and -.")
    const c = agents.code(name, "owner")
    return { agentCode: { server: c.server, line: c.line, until: c.until } }
  },
  "agent.revoke"(x) {
    agents.revoke(match(x.server, SERVER, "That is no server."))
  },
  "agent.list"() {
    return { agents: agents.list() }
  },
} satisfies Orders
