/** Orders of the page: news. */
import type { Orders } from "../orders.ts"
import { NEWS_KEY } from "../reply.ts"
import { isMember } from "../member.ts"
import { all, get, save } from "../store.ts"
import { no, num } from "../asked.ts"

export const orders = {
  news(x, me) {
    if (!me.owner && !isMember(me)) no("Only the owner can do that.")
    const at = Math.min(Math.floor(num(x.at, 0, Number.MAX_SAFE_INTEGER)), Date.now())
    const old = get("user", me.id)
    let prev: number | undefined = typeof old?.looked?.[NEWS_KEY] === "number" ? old.looked[NEWS_KEY] : undefined
    if (me.owner) {
      for (const u of all("user")) {
        if (u.role !== "owner" && u.id !== me.id) continue
        const v = u.looked?.[NEWS_KEY]
        if (typeof v === "number" && (prev === undefined || v > prev)) prev = v
      }
    }
    if (prev !== undefined && at <= prev) return
    const looked = { ...old?.looked, [NEWS_KEY]: at }
    save(
      "user",
      old
        ? { ...old, looked }
        : { id: me.id, name: "", email: "", role: me.owner ? "owner" : "guest", at: Date.now(), looked },
    )
  },
} satisfies Orders
