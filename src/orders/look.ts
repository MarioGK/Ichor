/** Orders of the page: look. */
import type { Orders } from "../orders.ts"
import * as access from "../access.ts"
import { lookKey, NEWS_KEY } from "../reply.ts"
import { get, save } from "../store.ts"
import { id, num } from "../asked.ts"

export const orders = {
  look(x, me) {
    const at = Math.min(Math.floor(num(x.at, 0, Number.MAX_SAFE_INTEGER)), Date.now())
    const p = access.myGod(me, id(x.project))
    if (p.archived) return
    const key = lookKey(p.id)
    const old = get("user", me.id)
    const prev = old?.looked?.[key] ?? 0
    const next = Math.max(prev, at)
    if (next <= prev) return
    const looked = Object.fromEntries(Object.entries(old?.looked ?? {}).filter(([k, v]) => typeof v === "number" && (k === NEWS_KEY || (k.startsWith("w:") && get("project", k.slice(2))))))
    looked[key] = next
    save("user", old ? { ...old, looked } : { id: me.id, name: "", email: "", role: me.owner ? "owner" : "guest", at: Date.now(), looked })
  },
} satisfies Orders
