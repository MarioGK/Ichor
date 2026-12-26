/** What the page can ask for. Every file in src/orders/ is found by itself and gives its part: `export const orders = { "thing.do": (x, me) => … } satisfies Orders`. */
import { readdirSync } from "node:fs"
import { join } from "node:path"
import type { Me } from "./auth.ts"
import { ORDERS, type OrderName } from "./rights.ts"

export type Order = (x: Record<string, unknown>, me: Me, ws?: unknown) => unknown
export type Orders = Partial<Record<OrderName, Order>>

/** All of them. Ichor does not start when one is there twice, or has its row in rights.ts and nobody does it. */
export async function allOrders(): Promise<Record<OrderName, Order>> {
  const all: Record<string, Order> = {}
  for (const f of readdirSync(join(import.meta.dir, "orders")).filter(f => f.endsWith(".ts")).sort())
    for (const [name, order] of Object.entries((await import(`./orders/${f}`) as { orders: Orders }).orders)) {
      if (name in all) throw new Error(`The order "${name}" is there twice, the second time in src/orders/${f}.`)
      all[name] = order
    }
  const without = Object.keys(ORDERS).filter(name => !(name in all))
  if (without.length) throw new Error(`Nobody does these orders: ${without.join(", ")}`)
  return all as Record<OrderName, Order>
}
