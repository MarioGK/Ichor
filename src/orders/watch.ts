/** Orders of the page: subscription-gated live telemetry for the Servers page. */
import { strictObject } from "valibot"
import { parse, vFlag } from "../asked.ts"
import { isMember } from "../member.ts"
import type { Orders } from "../orders.ts"
import { latestOwn } from "../own.ts"
import { sendOwnSnapshot, sendServerSnapshot, setWatchServers } from "../shared.ts"

const watchServers = strictObject({ on: vFlag })

export const orders = {
  "watch.servers"(x, me, ws) {
    if (!me.owner && !isMember(me)) throw new Error("Only the owner can do that.")
    const { on } = parse(watchServers, x)
    setWatchServers(ws, on, me)
    if (on) {
      sendOwnSnapshot(ws, latestOwn(), me)
      sendServerSnapshot(ws, me)
    }
  },
} satisfies Orders
