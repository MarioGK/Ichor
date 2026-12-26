import { id, text } from "../asked.ts"
import { inspectRental } from "../rent-console.ts"
import type { Orders } from "../orders.ts"

export const orders = {
  async "rent.console"(x) {
    const ticket = id(x.ticket)
    const output = await inspectRental(id(x.id), text(x.instance, 200), id(x.action), text(x.command ?? "", 4096))
    return { rentConsole: { ticket, output } }
  },
} satisfies Orders
