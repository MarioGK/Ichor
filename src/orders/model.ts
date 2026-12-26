/** Orders of the page: model. */
import type { Orders } from "../orders.ts"
import { canRun, setStar } from "../catalog.ts"
import { forceHear } from "../hearing.ts"
import { MODEL_KEY_RE, modelRouteAllowed, OPEN_CODE_CHOICE } from "../model-list.ts"
import { rentedCan } from "../rent-models.ts"
import { get } from "../store.ts"
import { flag, match, no, opt, SERVER } from "../asked.ts"

function canHear(serverId: string, key: string): boolean {
  const s = get("server", serverId)
  // Read only recorded rental answers so checking eligibility never queues a rental probe.
  if (s?.rented) return rentedCan(key) && (s.rented.answers?.[key] ?? 0) > 0
  return canRun(serverId, key)
}

export const orders = {
  "model.star"(x) { setStar(match(x.model, MODEL_KEY_RE, "A model is written as provider/model."), flag(x.on)) },
  async "model.hear"(x, me) {
    if (!me.owner) no("Only the owner can do that.")
    const key = match(x.model, MODEL_KEY_RE, "A model is written as provider/model.")
    if (!modelRouteAllowed(key)) no(OPEN_CODE_CHOICE)
    const server = opt(x.server, v => match(v, SERVER, "That is no server."))
    if (process.env.ICHOR_EMPTY) no("Model hearing checks are off in empty mode.")
    const ok = await forceHear(key, canHear, { serverId: server })
    if (!ok) no(server ? "That server cannot check this model right now." : "No online server can check this model right now.")
  },
} satisfies Orders
