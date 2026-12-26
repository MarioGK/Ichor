/** Orders of the page: feast. */
import type { Orders } from "../orders.ts"
import { NEWS_KEY } from "../reply.ts"
import { all, get, save } from "../store.ts"
import { num } from "../asked.ts"

export const orders = {
  feast(x, me) {
    const now = Date.now()
    const at = Math.min(Math.floor(num(x.at, 0, Number.MAX_SAFE_INTEGER)), now)
    const old = get("user", me.id)
    const mine = all("user").filter(u => u.id === me.id || (me.owner && u.role === "owner"))
    let seedNews: number | undefined
    if (!mine.some(u => typeof u.looked?.[NEWS_KEY] === "number")) {
      let bestFeast: number | undefined
      for (const u of mine) {
        if (typeof u.feast === "number" && (bestFeast === undefined || u.feast > bestFeast)) bestFeast = u.feast
      }
      seedNews = bestFeast ?? (me.owner ? at : now)
    }
    const feast = Math.max(old?.feast ?? 0, at)
    if (seedNews === undefined && old && old.feast === feast) return
    const looked = seedNews !== undefined ? { ...old?.looked, [NEWS_KEY]: seedNews } : old?.looked
    save(
      "user",
      old
        ? { ...old, feast, ...(looked !== undefined && { looked }) }
        : { id: me.id, name: "", email: "", role: me.owner ? "owner" : "guest", at: now, feast, ...(looked !== undefined && { looked }) },
    )
  },
} satisfies Orders
