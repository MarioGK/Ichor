import { picklist, strictObject } from "valibot"
import { parse } from "../asked.ts"
import type { Orders } from "../orders.ts"
import { get, save } from "../store.ts"

const preference = strictObject({ style: picklist(["fold", "flag"] as const) })

export const orders = {
  "god.captionStyle"(x, me) {
    const { style } = parse(preference, x)
    const user = get("user", me.id)
    if (!user) throw new Error("Sign in again to save your preference.")
    save("user", { ...user, godCaptionStyle: style })
  },
} satisfies Orders
